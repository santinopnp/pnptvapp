import React, { useState, useEffect, useCallback } from "react";
import { Helmet } from "react-helmet-async";
import { useParams, useNavigate, Link, useSearchParams } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { ApiError, getSocialPost, togglePostLike, updateProfile, type SocialPostItem } from "@/lib/api";
import SocialPostCard from "@/components/social/SocialPostCard";
import { GeoBlockedWall } from "@/components/GeoBlockedWall";

// Walk the reply_to_id chain up to 5 hops, returning ancestors in reverse
// (oldest first) so we can render them as a thread above the focused post.
async function fetchAncestorChain(post: SocialPostItem, depth = 0): Promise<SocialPostItem[]> {
  if (depth >= 5 || !post.reply_to_id) return [];
  try {
    const res = await getSocialPost(String(post.reply_to_id));
    if (!res?.post) return [];
    const above = await fetchAncestorChain(res.post, depth + 1);
    return [...above, res.post];
  } catch {
    return [];
  }
}

const APP_BASE = "https://pnptv.app";

function PostSkeleton() {
  return (
    <div className="glass-card-sm p-5 animate-pulse">
      <div className="flex gap-3 mb-4">
        <div className="w-12 h-12 rounded-full bg-white/10 flex-shrink-0" />
        <div className="flex-1 space-y-2 pt-1">
          <div className="h-4 bg-white/10 rounded w-36" />
          <div className="h-3 bg-white/10 rounded w-20" />
        </div>
      </div>
      <div className="space-y-2">
        <div className="h-3 bg-white/10 rounded w-full" />
        <div className="h-3 bg-white/10 rounded w-5/6" />
        <div className="h-3 bg-white/10 rounded w-4/6" />
      </div>
    </div>
  );
}

export default function PostDetail() {
  const { postId } = useParams<{ postId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user, isAdmin } = useAuth();
  // ?highlight=<replyId> — set by notificationDeepLink when a mention notif
  // pointed at a comment on this post. Passed down so SocialPostCard opens
  // the replies drawer and scrolls to that specific reply.
  const highlightReplyId = searchParams.get("highlight");

  const [post, setPost] = useState<SocialPostItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [geoBlocked, setGeoBlocked] = useState(false);
  const [ancestors, setAncestors] = useState<SocialPostItem[]>([]);
  // When the post is gated (403 from the API or scoped resource lock), capture
  // the upsell context so we render the "Upgrade to PRIME" card instead of a
  // generic "Post Not Found" message.
  const [locked, setLocked] = useState<{ upgradeUrl: string; reason: "prime" | "creator" | "member" | "bts"; creatorId?: string } | null>(null);
  const [contentDisclaimer, setContentDisclaimer] = useState(user?.contentDisclaimer || false);

  useEffect(() => {
    if (!postId) {
      setError("Invalid post link.");
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setLocked(null);
    setGeoBlocked(false);
    getSocialPost(postId)
      .then(async (res) => {
        if (!cancelled) {
          setPost(res.post);
          setLoading(false);
          // Load parent chain asynchronously — non-blocking, errors silently ignored
          if (res.post?.reply_to_id) {
            fetchAncestorChain(res.post).then((chain) => {
              if (!cancelled) setAncestors(chain);
            }).catch(() => {});
          }
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 451) {
          // Creator-level geo-block — render inline wall, not a page redirect.
          setGeoBlocked(true);
        } else if (err instanceof ApiError && err.status === 403) {
          const code = err.code || "";
          const creatorId = err.details?.creatorId as string | undefined;
          const reason: "prime" | "creator" | "member" | "bts" =
            code === "BTS_SUBSCRIPTION_REQUIRED"
              ? "bts"
              : code === "CREATOR_SUBSCRIPTION_REQUIRED" || err.details?.kind === "creator"
                ? "creator"
                : code === "MEMBER_REQUIRED"
                  ? "member"
                  : "prime";
          // BTS lock deep-links straight to the creator's profile with the
          // service pre-selected — one tap → booking flow.
          const btsUpgradeUrl = reason === "bts" && creatorId
            ? `/profile/${creatorId}#services`
            : err.details?.upgradeUrl || "/subscribe";
          setLocked({
            upgradeUrl: btsUpgradeUrl,
            reason,
            creatorId,
          });
        } else {
          setError(err instanceof Error ? err.message : "Post not found.");
        }
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [postId]);

  const handleLike = useCallback((id: number) => {
    togglePostLike(id)
      .then((res) => {
        setPost((prev) =>
          prev ? { ...prev, liked_by_me: res.liked, likes_count: res.likes_count ?? prev.likes_count } : prev
        );
      })
      .catch(() => {});
  }, []);

  const handleDelete = useCallback((_id: number) => {
    navigate(-1);
  }, [navigate]);

  const handleAcceptDisclaimer = useCallback(async () => {
    await updateProfile({ contentDisclaimer: true });
    setContentDisclaimer(true);
  }, []);

  const shareUrl = `${APP_BASE}/social/post/${postId}`;
  const metaTitle = post
    ? (post.video_title || `${post.author_first_name || post.author_username || "PNPtv"} on PNPtv!`)
    : "Post — PNPtv!";
  const metaDescription = post
    ? (post.video_description || post.content || "View this post on PNPtv! — the queer PNP community.").slice(0, 160)
    : "View this post on PNPtv! — the queer PNP community.";
  const metaImage = post?.video_thumbnail_url || (post?.media_type !== "video" ? post?.media_url : null);

  return (
    <div className="max-w-xl mx-auto px-4 py-6">
      <Helmet>
        <title>{metaTitle}</title>
        <meta name="description" content={metaDescription} />
        <meta property="og:title" content={metaTitle} />
        <meta property="og:description" content={metaDescription} />
        {metaImage && <meta property="og:image" content={metaImage.startsWith("/") ? `https://pnptv.app${metaImage}` : metaImage} />}
        <meta property="og:url" content={shareUrl} />
        <meta name="twitter:card" content="summary_large_image" />
        {metaImage && <meta name="twitter:image" content={metaImage.startsWith("/") ? `https://pnptv.app${metaImage}` : metaImage} />}
      </Helmet>

      {/* Back button */}
      <button
        onClick={() => navigate(-1)}
        className="flex items-center gap-2 text-sm mb-4 transition-colors hover:text-pnp-accent"
        style={{ color: "var(--pnp-text-secondary)" }}
      >
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5L8.25 12l7.5-7.5" />
        </svg>
        Back
      </button>

      {loading && <PostSkeleton />}

      {!loading && geoBlocked && <GeoBlockedWall />}

      {!loading && !geoBlocked && locked && (
        <div className="glass-card-sm p-8 text-center">
          <svg className="w-12 h-12 mx-auto mb-3" style={{ color: "var(--pnp-text-secondary)" }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" />
          </svg>
          <p className="text-white font-semibold mb-1">
            {locked.reason === "bts"
              ? "◈ Behind-the-scenes drop"
              : locked.reason === "creator"
                ? "Subscribe to unlock this video"
                : "PRIME members only"}
          </p>
          <p className="text-sm mb-5" style={{ color: "var(--pnp-text-secondary)" }}>
            {locked.reason === "bts"
              ? "Only fans with an active BTS subscription can see this creator's behind-the-scenes posts. $50/month, cancel anytime."
              : locked.reason === "creator"
                ? "This video is exclusive to the creator's subscribers."
                : "Upgrade to PRIME to watch this video and unlock all exclusive content."}
          </p>
          <Link
            to={locked.upgradeUrl}
            className="inline-flex items-center gap-2 text-sm font-semibold px-5 py-2.5 rounded-xl text-white transition-opacity hover:opacity-80"
            style={{
              background: locked.reason === "bts"
                ? "linear-gradient(135deg, #b8f5ff, #d4bfff)"
                : "linear-gradient(135deg, #D4007A, #E69138)",
              color: locked.reason === "bts" ? "#1a1a2e" : "#fff",
            }}
          >
            {locked.reason === "bts"
              ? "Get BTS access ◈"
              : locked.reason === "member"
                ? "Become a Member"
                : "Upgrade to PRIME"}
          </Link>
        </div>
      )}

      {!loading && !geoBlocked && error && !locked && (
        <div className="glass-card-sm p-8 text-center">
          <svg className="w-12 h-12 mx-auto mb-3" style={{ color: "var(--pnp-text-secondary)" }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
          </svg>
          <p className="text-white font-medium mb-1">Post Not Found</p>
          <p className="text-sm mb-5" style={{ color: "var(--pnp-text-secondary)" }}>{error}</p>
          <Link
            to="/social"
            className="inline-flex items-center gap-2 text-sm font-semibold px-5 py-2.5 rounded-xl text-white transition-opacity hover:opacity-80"
            style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
          >
            View Feed
          </Link>
        </div>
      )}

      {!loading && !geoBlocked && post && (
        <>
          {/* Parent chain — shown above focused post when it's a reply */}
          {ancestors.length > 0 && (
            <div className="mb-2 space-y-2">
              {ancestors.map((ancestor, i) => (
                <div
                  key={ancestor.id}
                  className="relative"
                  style={{ opacity: 0.75 + (i / ancestors.length) * 0.25 }}
                >
                  {/* Thread connector line */}
                  {i < ancestors.length - 1 && (
                    <div
                      className="absolute left-[18px] top-full w-0.5 h-3 z-10"
                      style={{ background: "rgba(255,255,255,0.12)" }}
                      aria-hidden="true"
                    />
                  )}
                  <SocialPostCard
                    post={ancestor}
                    currentUserId={String(user?.dbId || "")}
                    isAdmin={isAdmin}
                    userLang={user?.language || "en"}
                    onLike={(id) => { togglePostLike(id).catch(() => {}); }}
                    onDelete={() => {}}
                    onNavigate={navigate}
                    contentDisclaimerAccepted={contentDisclaimer}
                    onAcceptDisclaimer={handleAcceptDisclaimer}
                    viewerCity={user?.city ?? null}
                    viewerCountry={user?.country ?? null}
                    hideCreatorCta
                  />
                </div>
              ))}
              {/* Final connector into focused post */}
              <div
                className="ml-[18px] w-0.5 h-3"
                style={{ background: "rgba(255,255,255,0.12)" }}
                aria-hidden="true"
              />
            </div>
          )}
          <SocialPostCard
            post={post}
            currentUserId={String(user?.dbId || "")}
            isAdmin={isAdmin}
            userLang={user?.language || "en"}
            onLike={handleLike}
            onDelete={handleDelete}
            onNavigate={navigate}
            contentDisclaimerAccepted={contentDisclaimer}
            onAcceptDisclaimer={handleAcceptDisclaimer}
            viewerCity={user?.city ?? null}
            viewerCountry={user?.country ?? null}
            initialShowReplies
            highlightReplyId={highlightReplyId}
          />

          {/* CTA to view full feed */}
          <div className="glass-card-sm p-5 text-center mt-4">
            <div
              className="w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-3"
              style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
            >
              <img src="/Logo2-50.png" alt="PNPtv!" className="w-8 h-8 object-contain" />
            </div>
            <p className="text-white font-semibold mb-1">PNPtv!</p>
            <p className="text-xs mb-4" style={{ color: "var(--pnp-text-secondary)" }}>
              The queer PNP community. Connect, stream, and vibe.
            </p>
            <Link
              to="/social"
              className="inline-flex items-center gap-2 text-sm font-semibold px-5 py-2.5 rounded-xl text-white transition-opacity hover:opacity-80"
              style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
            >
              View more on PNPtv!
            </Link>
          </div>
        </>
      )}
    </div>
  );
}
