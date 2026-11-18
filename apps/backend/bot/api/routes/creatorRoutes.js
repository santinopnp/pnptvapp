const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const creatorController = require('../controllers/creatorController');
const cmsCreatorController = require('../controllers/cmsCreatorController');
const creatorPayoutController = require('../controllers/creatorPayoutController');
const authGuard = require('../middleware/authGuard');
const creatorGuard = require('../middleware/creatorGuard');
const { creatorLockGuard } = require('../middleware/creatorGuard');
const { creatorProgramGate, REDIS_KEY: CREATOR_PROGRAM_PAUSED_KEY, isCreatorProgramPaused } = require('../middleware/creatorProgramGate');
const roleGuard = require('../middleware/roleGuard');
const { adminGuard } = require('../../../middleware/guards');
const { getRedis } = require('../../../config/redis');

// M-03: rate-limit identity submission — 5 attempts per user per hour
const identitySubmitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.session?.user?.id || req.ip,
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      error: 'Too many submission attempts. Please wait before resubmitting.',
    }),
  standardHeaders: true,
  legacyHeaders: false,
});

// Wallet/payout-address writes — 10/hr per user. Slow but not blocking; tight
// enough to prevent an attacker with a stolen session from rotating the address
// between balance-read and payout-dispatch.
const walletWriteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.session?.user?.id || req.ip,
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      error: 'Too many wallet updates. Please wait before retrying.',
    }),
  standardHeaders: true,
  legacyHeaders: false,
});

// X campaign mutations — 20/hr per user. The in-handler advisory-lock enforces
// the absolute 2-campaign cap, but a rate limiter is still needed to prevent
// Grok-cost attacks from concurrent create/delete cycles.
const xCampaignWriteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.session?.user?.id || req.ip,
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      error: 'Too many campaign requests. Please wait before retrying.',
    }),
  standardHeaders: true,
  legacyHeaders: false,
});

// Subscription toggle — 5/hr per user. Prevents rapid open/close cycles
// from creating billing edge-cases on the creator's subscriber list.
const toggleSubLimiter = rateLimit({
  windowMs: 3600_000,
  max: 5,
  keyGenerator: (req) => String(req.session?.user?.id || req.ip),
  message: { error: 'Too many subscription toggles. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// FIX 6: Payout request — 3 per hour per user. Prevents accidental double-submission.
const payoutRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  keyGenerator: (req) => req.session?.user?.id || req.ip,
  message: { success: false, error: 'Too many payout requests. Please wait before trying again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const router = express.Router();

// ── ID document upload for enrollment ────────────────────────────────────────
const enrollmentUploadDir = path.join(__dirname, '../../../../../public/uploads/creator-enrollments');
if (!fs.existsSync(enrollmentUploadDir)) {
  fs.mkdirSync(enrollmentUploadDir, { recursive: true });
}
const ALLOWED_ENROLL_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);
const enrollmentUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, enrollmentUploadDir),
    filename: (req, file, cb) => {
      const rawExt = path.extname(file.originalname || '').toLowerCase();
      const ext = ALLOWED_ENROLL_EXTS.has(rawExt) ? rawExt : '.jpg';
      const uid = req.session?.user?.id || 'u';
      cb(null, `id-${uid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    },
  }),
  // 25 MB matches the /identity/submit route — raw phone-camera IDs regularly
  // hit 15–20 MB, and rejecting at 10 MB surfaced as a silent 500 (busboy
  // "Unexpected end of form") on the wizard. The wizard now client-compresses
  // to <1 MB before POSTing; this ceiling is the fallback for when in-browser
  // decoding fails (e.g. HEIC on Chrome Android).
  limits: { fileSize: 25 * 1024 * 1024, fieldSize: 250 * 1024 },
  fileFilter: (_req, file, cb) => {
    // Include HEIC/HEIF for iOS Safari uploads (default camera format on
    // modern iPhones), matching the /identity/submit allowlist.
    const allowed = ['image/jpeg', 'image/pjpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPEG, PNG, WebP, or HEIC images are allowed for ID document'));
  },
});

// Parallel to identity2257ErrorHandler — maps multer errors on /enroll to
// concrete 4xx responses. Without this, LIMIT_FILE_SIZE and filter rejects
// bubble up as a bare 500 with no useful message.
function enrollmentErrorHandler(err, _req, res, next) {
  if (!err) return next();
  const code = err.code || '';
  if (code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      success: false,
      error: 'File too large. ID photo must be under 25 MB.',
    });
  }
  if (code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({
      success: false,
      error: 'Unexpected file field. Attach only idDocument.',
    });
  }
  if (/Only JPEG, PNG, WebP, or HEIC/i.test(err.message || '')) {
    return res.status(400).json({ success: false, error: err.message });
  }
  if (/Unexpected end of form/i.test(err.message || '')) {
    return res.status(400).json({
      success: false,
      error: 'Upload was interrupted. Check your connection and try again.',
    });
  }
  return next(err);
}

// ── ID document upload for 2257 identity verification ────────────────────────
const identity2257UploadDir = path.join(__dirname, '../../../../../public/uploads/creator-2257');
if (!fs.existsSync(identity2257UploadDir)) {
  fs.mkdirSync(identity2257UploadDir, { recursive: true });
}
const identity2257Upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, identity2257UploadDir),
    filename: (_req, file, cb) => {
      const rawExt = path.extname(file.originalname || '').toLowerCase();
      const ext = ALLOWED_ENROLL_EXTS.has(rawExt) ? rawExt : '.jpg';
      cb(null, `id2257-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    },
  }),
  // 25 MB — modern phone-camera ID photos regularly hit 15-20 MB (HEIC/JPEG raw)
  // and rejecting at 10 MB was causing silent 500s that surfaced to the user as
  // "Identity submission failed" with no cause.
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    // Include HEIC/HEIF for iOS Safari uploads (default camera format on modern
    // iPhones). We still store with the original extension; downstream review
    // handles conversion if needed.
    const allowed = ['image/jpeg', 'image/pjpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPEG, PNG, WebP, or HEIC images are allowed for ID document'));
  },
});

// Multer error mapper for the 2257 identity endpoint. Without this the raw
// busboy "Unexpected end of form" bubbles up as a 500 with no useful cause,
// which is exactly what @frankboxreal_x hit while trying to onboard.
function identity2257ErrorHandler(err, _req, res, next) {
  if (!err) return next();
  const code = err.code || '';
  if (code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      success: false,
      error: 'File too large. Each image must be under 25 MB.',
    });
  }
  if (code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({
      success: false,
      error: 'Unexpected file field. Attach only idDocument and idSelfie.',
    });
  }
  if (/Only JPEG, PNG, WebP, or HEIC/i.test(err.message || '')) {
    return res.status(400).json({ success: false, error: err.message });
  }
  if (/Unexpected end of form/i.test(err.message || '')) {
    return res.status(400).json({
      success: false,
      error: 'Upload was interrupted. Check your connection and try again.',
    });
  }
  return next(err);
}

// ── User routes (auth required) ───────────────────────────────────────────────
router.get('/eligibility', authGuard, creatorController.getEligibility);

// Enrollment flow (replaces old /activate for new users)
router.post('/enroll', authGuard, creatorProgramGate, identitySubmitLimiter, enrollmentUpload.single('idDocument'), enrollmentErrorHandler, creatorController.submitEnrollment);
router.get('/enrollment', authGuard, creatorController.getEnrollment);

// Legacy direct activation — admin-only; bypasses KYC enrollment flow
router.post('/activate', adminGuard, creatorController.activateCreator);

// Creator sets their own monthly subscription price ($1-$500). 2026-07-24 —
// replaces the deprecated Ice/Crystal/Diamond tier switcher.
router.put('/price', authGuard, creatorGuard, creatorController.setCreatorPrice);

router.get('/dashboard', authGuard, creatorGuard, creatorController.getDashboard);

// Self-owned moderation history. Not creator-gated: any suspended user still
// needs to see their record + strike history to file appeals.
router.get('/moderation-history', authGuard, creatorController.getModerationHistory);

// Creator wallet routes
router.get('/wallet', authGuard, creatorController.getWalletAddress);
// FIX 5: creatorGuard added — prevents non-creators from writing a wallet address
router.post('/wallet', authGuard, creatorGuard, walletWriteLimiter, creatorController.saveWalletAddress);

// Toggle whether the creator accepts new memberships
router.post('/toggle-subscription', authGuard, creatorGuard, toggleSubLimiter, creatorController.toggleSubscription);

// ── CMS routes (active creators only) ────────────────────────────────────────
// GETs stay open so locked creators can still review their own content.
// Write operations require that the creator is not onboarding-locked.
// All /cms/* routes — even GETs — require an active creator profile.
// Without creatorGuard any authenticated user could read another creator's
// performer-scoped content list, or trigger getOrCreatePerformer (which
// mutates Directus state). creatorLockGuard still applies on writes so a
// creator pending onboarding can read drafts but not write.
router.get('/cms/profile', authGuard, creatorGuard, cmsCreatorController.getProfile);
router.put('/cms/profile', authGuard, creatorGuard, creatorLockGuard, cmsCreatorController.updateProfile);

router.get('/cms/content', authGuard, creatorGuard, cmsCreatorController.listContent);
router.post('/cms/content', authGuard, creatorGuard, creatorLockGuard, cmsCreatorController.createContent);
router.patch('/cms/content/:id', authGuard, creatorGuard, creatorLockGuard, cmsCreatorController.updateContent);
router.delete('/cms/content/:id', authGuard, creatorGuard, creatorLockGuard, cmsCreatorController.deleteContent);

router.get('/cms/shows', authGuard, creatorGuard, cmsCreatorController.listShows);
router.post('/cms/shows', authGuard, creatorGuard, creatorLockGuard, cmsCreatorController.createShow);
router.patch('/cms/shows/:id', authGuard, creatorGuard, creatorLockGuard, cmsCreatorController.updateShow);
router.delete('/cms/shows/:id', authGuard, creatorGuard, creatorLockGuard, cmsCreatorController.deleteShow);

router.post('/cms/upload', authGuard, creatorGuard, creatorLockGuard, ...cmsCreatorController.uploadMedia);

// ── Self-serve onboarding provisioning ───────────────────────────────────────
// Idempotent: creates 2 default channels + subscriber hangout if not already present.
router.post('/provision-defaults', authGuard, creatorGuard, creatorController.provisionDefaults);

// ── Channel management (active creators) ─────────────────────────────────────
router.get('/channels', authGuard, creatorController.listOwnChannels);
router.post('/channels', authGuard, creatorGuard, creatorLockGuard, creatorController.createChannel);
router.patch('/channels/:id', authGuard, creatorGuard, creatorLockGuard, creatorController.updateChannel);
router.delete('/channels/:id', authGuard, creatorGuard, creatorLockGuard, creatorController.deleteChannel);

// ── Channel collaborators (owner-only mutation) ───────────────────────────────
router.post('/channels/:id/collaborators', authGuard, creatorGuard, creatorLockGuard, creatorController.addCollaborator);
router.delete('/channels/:id/collaborators', authGuard, creatorGuard, creatorLockGuard, creatorController.removeCollaborator);

// ── Milestone routes (auth required) ─────────────────────────────────────────
// IMPORTANT: must come BEFORE /:creatorId/* param routes
router.get('/milestones', authGuard, creatorGuard, creatorController.getMilestones);
router.post('/milestones/:id/respond', authGuard, creatorGuard, creatorController.respondToMilestone);

// ── Creator panel: subscribers, consents, X campaigns ────────────────────────
router.get('/earnings', authGuard, creatorGuard, creatorController.getCreatorEarnings);
router.get('/payout/balance', authGuard, creatorGuard, creatorPayoutController.getPayoutBalance);
// FIX 6: payoutRequestLimiter — 3/hr per user prevents double-submission abuse
router.post('/payout/request', authGuard, creatorGuard, payoutRequestLimiter, creatorPayoutController.requestPayout);
router.get('/payout/history', authGuard, creatorGuard, creatorPayoutController.getPayoutHistory);
// Weekly approval workflow (Mondays 9am->4pm Bogota) — creator side
router.get('/payout/weekly/pending', authGuard, creatorGuard, creatorPayoutController.getPendingApproval);
router.post('/payout/weekly/:id/approve', authGuard, creatorGuard, creatorPayoutController.approveWeekly);
router.post('/payout/weekly/:id/reject', authGuard, creatorGuard, creatorPayoutController.rejectWeekly);
router.get('/subscribers', authGuard, creatorGuard, creatorController.getMySubscribers);
router.get('/channel-subscribers', authGuard, creatorGuard, creatorController.getMyChannelSubscribers);
router.get('/consents', authGuard, creatorGuard, creatorController.getMyConsents);
router.post('/privacy/accept', authGuard, creatorGuard, creatorController.acceptPrivacyPolicy);
router.post('/terms/accept', authGuard, creatorGuard, creatorController.acceptCreatorTerms);
router.get('/announce-consent', authGuard, creatorGuard, creatorController.getAnnounceConsent);
router.post('/announce-consent', authGuard, creatorGuard, creatorController.setAnnounceConsent);
router.get('/setup/status', authGuard, creatorGuard, creatorController.getSetupStatus);
router.get('/x-account', authGuard, creatorGuard, creatorController.getMyXAccount);
router.get('/x-campaigns', authGuard, creatorGuard, creatorController.getMyXCampaigns);
router.post('/x-campaigns', authGuard, creatorGuard, xCampaignWriteLimiter, creatorController.createMyXCampaign);
router.put('/x-campaigns/:id', authGuard, creatorGuard, xCampaignWriteLimiter, creatorController.updateMyXCampaign);
router.post('/x-campaigns/:id/pause', authGuard, creatorGuard, xCampaignWriteLimiter, creatorController.pauseMyXCampaign);
router.post('/x-campaigns/:id/resume', authGuard, creatorGuard, xCampaignWriteLimiter, creatorController.resumeMyXCampaign);
router.delete('/x-campaigns/:id', authGuard, creatorGuard, xCampaignWriteLimiter, creatorController.deleteMyXCampaign);
router.get('/x-campaigns/:campId/history', authGuard, creatorGuard, creatorController.getMyXCampaignHistory);

// ── Admin routes ──────────────────────────────────────────────────────────────
// IMPORTANT: static paths must come BEFORE /:creatorId/* param routes
router.get('/applications', authGuard, roleGuard('admin', 'superadmin'), creatorController.listApplications);
router.post('/applications/:id/approve', authGuard, roleGuard('admin', 'superadmin'), creatorController.approveApplication);
router.post('/applications/:id/reject', authGuard, roleGuard('admin', 'superadmin'), creatorController.rejectApplication);
router.get('/active', authGuard, roleGuard('admin', 'superadmin'), creatorController.listActiveCreators);

// Enrollment management
router.get('/enrollments', authGuard, roleGuard('admin', 'superadmin'), creatorController.listEnrollments);
router.post('/enrollments/:id/approve', authGuard, roleGuard('admin', 'superadmin'), creatorController.approveEnrollment);
router.post('/enrollments/:id/reject', authGuard, roleGuard('admin', 'superadmin'), creatorController.rejectEnrollment);

// ── Identity verification (2257) — user-facing ───────────────────────────────
// IMPORTANT: must come BEFORE /:creatorId/* param routes
router.post('/identity/submit', authGuard, identitySubmitLimiter, identity2257Upload.fields([{ name: 'idDocument', maxCount: 1 }, { name: 'idSelfie', maxCount: 1 }]), identity2257ErrorHandler, creatorController.submit2257);
router.get('/identity/status', authGuard, creatorController.get2257Status);

// Persona hosted-flow (automated government-ID verification)
router.post('/identity/persona/start', authGuard, identitySubmitLimiter, creatorController.startPersonaInquiry);
router.get('/identity/persona/status', authGuard, creatorController.getPersonaStatus);

// ── Identity verification (2257) — admin management ──────────────────────────
// IMPORTANT: export route must come BEFORE /:userId param route
router.get('/2257/records/export', adminGuard, creatorController.export2257Records);
router.get('/2257/records', adminGuard, creatorController.list2257Records);
router.post('/2257/records/:userId/approve', adminGuard, creatorController.approve2257);
router.post('/2257/records/:userId/reject', adminGuard, creatorController.reject2257);

// ── Creator invite links ──────────────────────────────────────────────────────
const inviteLinkService = require('../../../services/inviteLinkService');
const { query: pgQuery } = require('../../../config/postgres');

const inviteLinkCreateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.session?.userId || req.ip,
  standardHeaders: true,
  legacyHeaders: false,
});

// GET /api/webapp/creator/invite-links — list own links
router.get('/invite-links', authGuard, creatorGuard, async (req, res) => {
  try {
    const links = await inviteLinkService.listLinksByCreator(req.session.userId);
    res.json({ success: true, links });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/webapp/creator/invite-links — create a new scoped link
router.post('/invite-links', authGuard, creatorGuard, inviteLinkCreateLimiter, async (req, res) => {
  try {
    const { resourceType, resourceId, durationHours = 72, maxUses, note } = req.body;

    if (!resourceType || !['channel', 'creator'].includes(resourceType)) {
      return res.status(400).json({ success: false, error: 'resourceType must be "channel" or "creator"' });
    }
    if (!resourceId) {
      return res.status(400).json({ success: false, error: 'resourceId is required' });
    }

    const userId = String(req.session.userId);

    // Verify ownership
    if (resourceType === 'channel') {
      const { rows } = await pgQuery(
        `SELECT id FROM channels WHERE id = $1::int AND creator_id = $2`,
        [resourceId, userId],
      );
      if (rows.length === 0) {
        return res.status(403).json({ success: false, error: 'Channel not found or not owned by you' });
      }
    } else {
      // creator — resourceId must be their own pnptv_id
      const { rows } = await pgQuery(
        `SELECT id FROM users WHERE (id = $1 OR pnptv_id = $1) AND id = $2`,
        [String(resourceId), userId],
      );
      if (rows.length === 0) {
        return res.status(403).json({ success: false, error: 'Creator resource must match your own profile' });
      }
    }

    const link = await inviteLinkService.createLink({
      createdBy: userId,
      note: note ? String(note).slice(0, 200) : null,
      maxUses: maxUses ? parseInt(maxUses, 10) : null,
      isLifetime: false,
      primeHours: 0,
      resourceType,
      resourceId: String(resourceId),
      durationHours: Math.min(720, Math.max(1, parseInt(durationHours, 10) || 72)),
    });

    res.json({
      success: true,
      code: link.code,
      url: `https://pnptv.app/invite/${link.code}`,
      link,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/webapp/creator/invite-links/:code — deactivate own link
router.delete('/invite-links/:code', authGuard, creatorGuard, async (req, res) => {
  try {
    const ok = await inviteLinkService.deactivateLink(req.params.code, req.session.userId);
    if (!ok) return res.status(404).json({ success: false, error: 'Link not found or not owned by you' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Creator program global kill-switch (admin) ────────────────────────────────
router.get('/program/status', authGuard, adminGuard, async (_req, res) => {
  try {
    const paused = await isCreatorProgramPaused();
    res.json({ success: true, paused });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
router.post('/program/pause', authGuard, adminGuard, async (_req, res) => {
  try {
    await getRedis().set(CREATOR_PROGRAM_PAUSED_KEY, '1');
    res.json({ success: true, paused: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
router.post('/program/resume', authGuard, adminGuard, async (_req, res) => {
  try {
    await getRedis().del(CREATOR_PROGRAM_PAUSED_KEY);
    res.json({ success: true, paused: false });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Param routes LAST ─────────────────────────────────────────────────────────
// Note: /:creatorId/subscription-status, /:creatorId/subscribe, and /:creatorId/unsubscribe
// are registered in routes.js (with rate limiting) and must NOT be duplicated here.
router.get('/:creatorId/strikes', authGuard, roleGuard('admin', 'superadmin'), creatorController.getStrikes);
router.post('/:creatorId/strike', authGuard, roleGuard('admin', 'superadmin'), creatorController.issueStrike);
router.get('/:creatorId/engagement', adminGuard, creatorController.getCreatorEngagement);
router.post('/:creatorId/promote', adminGuard, creatorController.adminActivateCreator);
router.post('/:creatorId/set-eligible', adminGuard, creatorController.adminSetEligible);

module.exports = router;
