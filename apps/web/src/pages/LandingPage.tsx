import React, { useState, useEffect, useRef, useCallback } from "react";
import { Link } from "react-router-dom";
import { LanguageSelector } from "@/components/LanguageSelector";
import { magicLinkStart, passkeyBegin, passkeyFinish, checkAuthStatus, passkeyRegisterBegin, passkeyRegisterFinish, addRecoveryEmail } from "@/lib/api";
import { sanitizeReturnTo } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { StickyHeader } from "@/components/landing/StickyHeader";
import { PublicHero, type PublicStats } from "@/components/landing/PublicHero";
import { FeaturedCreators } from "@/components/landing/FeaturedCreators";
import { HowItWorks } from "@/components/landing/HowItWorks";
import { Testimonials } from "@/components/landing/Testimonials";
import { SafeSaneCommunity } from "@/components/landing/SafeSaneCommunity";
import { PublicFooter } from "@/components/landing/PublicFooter";
import { AdSlot } from "@/components/AdSlot";

// ── WebAuthn helpers ──────────────────────────────────────────────────────────
// Authentik's flow executor returns binary fields as base64url strings; the
// browser's PublicKeyCredential API speaks ArrayBuffers.  Convert in both
// directions so we can drive the ceremony inline without redirects.

function b64urlToBuffer(s: string): ArrayBuffer {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const b64 = (s + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i);
  return buf;
}

function bufferToB64url(buf: ArrayBuffer | null | undefined): string | undefined {
  if (!buf) return undefined;
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Probe for a real, usable platform authenticator (Face ID / Touch ID / Android biometrics).
// iOS in-app browsers (Instagram/TikTok/Facebook) expose PublicKeyCredential
// but return false here — we skip passkey UX and go straight to magic-link.
async function hasPlatformAuthenticator(): Promise<boolean> {
  try {
    if (typeof window === "undefined" || !window.PublicKeyCredential) return false;
    if (typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== "function") return false;
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

const API_BASE = import.meta.env.VITE_API_URL || "https://pnptv.app";

// ── Spinner ───────────────────────────────────────────────────────────────────

function Spinner() {
  return (
    <svg className="animate-spin h-5 w-5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

// ── Sheet content ─────────────────────────────────────────────────────────────

export const sheets: Record<string, { title: string; emoji: string; body: React.ReactNode }> = {
  about: {
    title: "What is PNPtv?",
    emoji: "👋",
    body: (
      <div className="space-y-3">
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          A <span className="text-white font-medium">private members-only community</span> for gay, bisexual, and queer men — built from inside the PNP community, not looking at it from the outside.
        </p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          Post, stream, hang out, meet people nearby — without judgment, algorithms, or bans.
          Built on a <span className="text-white font-medium">Duty of Care model</span> that treats your wellbeing as infrastructure, not an afterthought.
        </p>
        <div className="space-y-2">
          {[
            { e: "🔒", t: "Private by design", b: "Nothing leaves our walls unless you share it. Your location is fuzzy-anonymized. Your data is never sold." },
            { e: "🌈", t: "Built from inside the community", b: "Every feature designed with real PNP lived experience. Community vocabulary is never censored." },
            { e: "📱", t: "Works in your browser", b: "No app store flags. Open pnptv.app on any phone. Install it for push notifications." },
          ].map(c => (
            <div key={c.t} className="flex gap-3 p-3 rounded-xl bg-pnp-surface border border-pnp-border">
              <span className="text-lg flex-shrink-0">{c.e}</span>
              <div>
                <p className="text-white text-xs font-semibold">{c.t}</p>
                <p className="text-pnp-textSecondary text-xs mt-0.5">{c.b}</p>
              </div>
            </div>
          ))}
        </div>
        <a href="/docs" className="block text-center text-xs font-semibold text-gradient mt-1">Read our research & documentation →</a>
      </div>
    ),
  },
  feed: {
    title: "Feed",
    emoji: "📣",
    body: (
      <div className="space-y-3">
        <p className="text-xs font-bold uppercase tracking-widest text-gradient">Like X — but ours</p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          Post text, photos, or videos. Like, reply, repost. Follow people you vibe with and get a feed
          that's actually relevant — <span className="text-white font-medium">no shadow banning, no ads, no content police.</span>
        </p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          Community language — party culture, lifestyle, all of it — is protected here. Creators can lock exclusive posts for subscribers. Cross-post to X in one tap.
        </p>
      </div>
    ),
  },
  hangouts: {
    title: "Hangouts",
    emoji: "🎙️",
    body: (
      <div className="space-y-3">
        <p className="text-xs font-bold uppercase tracking-widest text-gradient">Like Discord — but simpler</p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          Create a Hangout, invite your people, jump into group video or voice.
          Public rooms or private ones — you set the vibe and the access level.
        </p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          <span className="text-white font-medium">No bots. No server setup. No 47 channels you'll never use.</span> Just your people in a room.
        </p>
      </div>
    ),
  },
  live: {
    title: "Live",
    emoji: "🔴",
    body: (
      <div className="space-y-3">
        <p className="text-xs font-bold uppercase tracking-widest text-gradient">Stream on your terms ☁️</p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          Stream from your browser or OBS with a key. Followers get notified instantly, chat in real-time, and tip you directly.
        </p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          <span className="text-white font-medium">No strikes. No suspensions. No content police.</span> Our moderation understands the difference between community expression and actual harm.
        </p>
      </div>
    ),
  },
  nearby: {
    title: "Connect",
    emoji: "📍",
    body: (
      <div className="space-y-3">
        <p className="text-xs font-bold uppercase tracking-widest text-gradient">Find your people — privately</p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          See community members and PNP-friendly venues near you on a map.
          <span className="text-white font-medium"> No bots, no algorithms, no outing risk.</span>
        </p>
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          Your location is never precise — we apply a cryptographic offset so you're never pinpointed. <span className="text-white font-medium">Nothing is ever sold to data brokers.</span>
        </p>
      </div>
    ),
  },
  creators: {
    title: "Creators",
    emoji: "💰",
    body: (
      <div className="space-y-3">
        <p className="text-pnp-textSecondary text-sm leading-relaxed">
          Subscriptions, exclusive content, tips, live streaming —
          <span className="text-white font-medium"> you keep 70% of everything. Tips from live streams are 100% yours.</span>
        </p>
        <div className="flex gap-2">
          {[{ v: "70%", l: "Content revenue" }, { v: "100%", l: "Live tips" }, { v: "Fast", l: "Crypto payouts" }].map(s => (
            <div key={s.l} className="flex-1 text-center p-3 rounded-xl bg-pnp-surface border border-pnp-border">
              <div className="text-base font-bold text-gradient">{s.v}</div>
              <div className="text-pnp-textSecondary text-[10px] mt-0.5">{s.l}</div>
            </div>
          ))}
        </div>
        <p className="text-pnp-textSecondary text-xs leading-relaxed">Every transaction is in your ledger — verify your 70% yourself, transaction by transaction.</p>
        <Link to="/become-a-model" className="block w-full text-center py-3 rounded-xl text-sm font-semibold border border-pnp-border text-pnp-textSecondary hover:text-white hover:border-white/30 transition-colors">
          Apply as a Creator →
        </Link>
      </div>
    ),
  },
  payments: {
    title: "Payments",
    emoji: "💳",
    body: (
      <div className="space-y-2">
        <p className="text-pnp-textSecondary text-sm mb-3">Discreet, crypto-native payments — no card traces, no chargebacks.</p>
        {[
          { e: "⚡", t: "USDC on Base", b: "Pay with USDC on Base via your Privy embedded wallet. Near-instant confirmation, low fees, no bank involved." },
          { e: "⚡💲", t: "Ru$h", b: "Buy Ru$h inside the app for tips, subscriptions & exclusive content. 1 USD = 6 Ru$h." },
        ].map(c => (
          <div key={c.t} className="flex gap-3 p-3 rounded-xl bg-pnp-surface border border-pnp-border">
            <span className="text-lg flex-shrink-0">{c.e}</span>
            <div>
              <p className="text-white text-xs font-semibold">{c.t}</p>
              <p className="text-pnp-textSecondary text-xs mt-0.5">{c.b}</p>
            </div>
          </div>
        ))}
        <p className="text-pnp-textSecondary/50 text-[10px] text-center pt-1">Encrypted · Discreet · We never store card data</p>
      </div>
    ),
  },
  safety: {
    title: "Safety & Wellbeing",
    emoji: "🛡️",
    body: (
      <div className="space-y-3">
        <p className="text-pnp-textSecondary text-sm leading-relaxed">Built on a <span className="text-white font-medium">Duty of Care model</span> — safety infrastructure designed from inside the community, not imposed from outside.</p>
        <div className="space-y-2">
          {[
            { t: "Age & identity verification for all members", sub: "ID verification required. We protect the community." },
            { t: "Wellness Mode & Use Tracker", sub: "Self-imposed rest periods with deliberate friction. Private session log — only you see it." },
            { t: "Community-calibrated moderation", sub: "Our filter knows the difference between party culture and actual harm vectors." },
            { t: "Encrypted DMs & fuzzy location", sub: "Your messages and location are protected by design, not policy." },
            { t: "Human review of all reports", sub: "Real people who understand this community handle every flag." },
          ].map(item => (
            <div key={item.t} className="flex gap-2.5 items-start">
              <svg className="w-4 h-4 mt-0.5 flex-shrink-0 text-pnp-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
              <div>
                <p className="text-pnp-textSecondary text-xs font-semibold text-white">{item.t}</p>
                <p className="text-pnp-textSecondary text-[11px]">{item.sub}</p>
              </div>
            </div>
          ))}
          <div className="flex gap-2.5 items-start">
            <svg className="w-4 h-4 mt-0.5 flex-shrink-0 text-pnp-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
            </svg>
            <div>
              <p className="text-pnp-textSecondary text-[11px] leading-relaxed">
                The use of substances can be recreational or problematic and may affect your physical, mental, social, and spiritual health. At PNPtv, we believe in the right to make informed choices.{" "}
                <Link to="/self-care" className="text-pnp-accent font-semibold">Visit the Self-Care Center →</Link>
              </p>
            </div>
          </div>
        </div>
        <div className="flex gap-2 pt-1">
          <a href="/safety" className="flex-1 text-center text-xs font-semibold text-gradient">Safety resources →</a>
          <a href="/docs" className="flex-1 text-center text-xs font-semibold text-gradient">Our research →</a>
        </div>
      </div>
    ),
  },
};

const navItems = [
  { id: "about",    emoji: "👋", label: "About" },
  { id: "feed",     emoji: "📣", label: "Feed" },
  { id: "hangouts", emoji: "🎙️", label: "Hangouts" },
  { id: "live",     emoji: "🔴", label: "Live" },
  { id: "nearby",   emoji: "📍", label: "Connect" },
  { id: "creators", emoji: "💰", label: "Creators" },
  { id: "payments", emoji: "💳", label: "Payments" },
  { id: "safety",   emoji: "🛡️", label: "Safety" },
] as const;

const legalLinks = [
  { label: "Terms", href: "/terms" },
  { label: "Privacy", href: "/privacy" },
  { label: "Cookies", href: "/cookies" },
  { label: "Content Policy", href: "/content-policy" },
  { label: "DMCA", href: "/dmca" },
  { label: "Refunds", href: "/refunds" },
  { label: "Safety", href: "/safety" },
  { label: "Research", href: "/docs" },
  { label: "Contact", href: "/contact" },
];

// ── LandingPage ───────────────────────────────────────────────────────────────

export function LandingPage() {
  // Surface OIDC errors from backend redirect (?oidc_error=...)
  const [oidcError, setOidcError] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("oidc_error");
  });

  // Surface magic-link verify errors from backend redirect (?magic_error=...)
  const [magicError, setMagicError] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("magic_error");
  });

  // Surface generic reason banners (?reason=session_expired from App.tsx socket event)
  const [reasonBanner, setReasonBanner] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("reason");
  });

  // Magic-link send flow state
  type MagicState = "hidden" | "form" | "sending" | "sent";
  const [magicState, setMagicState] = useState<MagicState>("hidden");
  const [magicEmail, setMagicEmail] = useState("");
  const [magicSendError, setMagicSendError] = useState<string | null>(null);
  const [magicSentTo, setMagicSentTo] = useState<string | null>(null);

  // Passkey ceremony state. The primary "Continue with PNPtv ID" button
  // attempts WebAuthn inline; on failure the magic-link form is auto-opened.
  const [passkeyState, setPasskeyState] = useState<"idle" | "trying">("idle");
  const [passkeyHint, setPasskeyHint] = useState<string | null>(null);

  // Native registration form state
  type RegState = "hidden" | "form" | "submitting";
  const [regState, setRegState] = useState<RegState>("hidden");
  const [regEmail, setRegEmail] = useState("");
  const [regUsername, setRegUsername] = useState("");

  const [regError, setRegError] = useState<string | null>(null);

  // Telegram deep-link flow state
  type TgState = "idle" | "waiting" | "error";
  const [tgState, setTgState] = useState<TgState>("idle");
  const [tgError, setTgError] = useState<string | null>(null);
  const [tgFallbackUrl, setTgFallbackUrl] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pendingTokenRef = useRef<string | null>(null);

  // Google OAuth loading state
  const [googleLoading, setGoogleLoading] = useState(false);

  // "Payment applied" toast — set after a successful /api/checkout/claim on Google login
  const [claimToast, setClaimToast] = useState<number | null>(null);

  // Post-X-login sequence. Triggered by the X callback appending
  // ?post_login=x[&add_email=1] so we can chain: recovery-email → passkey → app.
  type RecoveryState = "hidden" | "form" | "sending" | "sent";
  const [recoveryState, setRecoveryState] = useState<RecoveryState>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("add_email") === "1" ? "form" : "hidden";
  });
  const [recoveryEmail, setRecoveryEmail] = useState("");
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  // Which auth flow just landed the user on this page — drives copy in the
  // email-step + passkey-prompt overlays. "magic" keeps the legacy "Your email
  // link worked" hint; X/Telegram/Google show a generic welcome.
  const [postLoginSource, setPostLoginSource] = useState<"none" | "magic" | "x" | "telegram" | "google">(() => {
    try {
      const p = new URLSearchParams(window.location.search);
      if (p.get("magic_verified") === "1") return "magic";
      if (p.get("post_login") === "x") return "x";
      if (p.get("post_login") === "google") return "google";
    } catch { /* ignore */ }
    return "none";
  });
  const isThirdPartyPostLogin = postLoginSource === "x" || postLoginSource === "telegram" || postLoginSource === "google";

  // Returning-user personalization. `pnptv_last_auth` reflects the most recent
  // method; `pnptv_last_telegram_*` persist across other logins so the Telegram
  // button stays personalized even after the user later signs in via PNPtv ID.
  const lastAuth = (() => {
    try { return localStorage.getItem("pnptv_last_auth"); } catch { return null; }
  })();
  const lastTgUsername = (() => {
    try { return localStorage.getItem("pnptv_last_telegram_username") || localStorage.getItem("pnptv_last_username"); } catch { return null; }
  })();
  const lastTgPhoto = (() => {
    try { return localStorage.getItem("pnptv_last_telegram_photo"); } catch { return null; }
  })();

  // ── Post-auth passkey registration prompt ────────────────────────────────
  // Shown after magic link click OR after Telegram/registration auth.
  // The user is already authenticated at this point; we offer to register a
  // passkey before proceeding to the app.
  const [showPasskeyPrompt, setShowPasskeyPrompt] = useState(false);
  const [passkeyRegistering, setPasskeyRegistering] = useState(false);
  const [passkeyPromptCountdown, setPasskeyPromptCountdown] = useState(30);
  const pendingRedirectRef = useRef<string>("/");
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Device biometric label: "Face ID", "fingerprint", or "your device PIN"
  const [biometricLabel, setBiometricLabel] = useState<string>("your device");

  // Active bottom sheet (carousel pills)
  const [activeSheet, setActiveSheet] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const requested = params.get("sheet");
    const valid = new Set(["about", "feed", "hangouts", "live", "nearby", "creators", "payments", "safety"]);
    return requested && valid.has(requested) ? requested : null;
  });

  // LATAM performer-focus mode (backend redirect with ?focus=performer)
  const params = new URLSearchParams(window.location.search);
  const performerFocus = params.get("focus") === "performer";
  const performerCountry = params.get("country") || null;

  // ── i18n ─────────────────────────────────────────────────────────────────
  const t = useI18n();

  // ── Public data — no auth required ───────────────────────────────────────
  const [stats, setStats] = useState<PublicStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);

  // Scroll targets
  const authRef = useRef<HTMLDivElement>(null);
  const creatorsRef = useRef<HTMLElement>(null);

  const fetchStats = useCallback(() => {
    fetch("/api/public/stats")
      .then((r) => r.json())
      .then((data) => {
        if (data.success && data.stats) setStats(data.stats);
      })
      .catch(() => { /* silently fail — stat pills just show fallback */ })
      .finally(() => setStatsLoading(false));
  }, []);


  const scrollToAuth = useCallback(() => {
    authRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const scrollToCreators = useCallback(() => {
    creatorsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  useEffect(() => { fetchStats(); }, [fetchStats]);

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);

  // Auto-dismiss the payment-applied toast after 6 seconds
  useEffect(() => {
    if (!claimToast) return;
    const t = setTimeout(() => setClaimToast(null), 6000);
    return () => clearTimeout(t);
  }, [claimToast]);

  // Detect platform authenticator type for device-specific copy
  useEffect(() => {
    if (typeof window === "undefined" || !window.PublicKeyCredential) return;
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("mac")) {
      // Apple devices: check if it's iPhone/iPad (Touch ID / Face ID) vs Mac (Touch ID)
      if (ua.includes("iphone") || ua.includes("ipad")) {
        setBiometricLabel("Face ID or Touch ID");
      } else {
        setBiometricLabel("Touch ID or your Mac's PIN");
      }
    } else if (ua.includes("android")) {
      setBiometricLabel("your fingerprint or face");
    } else {
      setBiometricLabel("Windows Hello or your PIN");
    }
  }, []);

  // After a successful Telegram poll, decide whether to gate on the
  // recovery-email step (new/existing account with no email on file) or go
  // straight to the passkey prompt. Mirrors the /login?post_login=x flow.
  const finishTelegramAuth = useCallback((emailNeeded: boolean, redirectTo: string) => {
    setPostLoginSource("telegram");
    if (emailNeeded) {
      pendingRedirectRef.current = redirectTo;
      setRecoveryState("form");
      return;
    }
    offerPasskeyOrRedirect(redirectTo);
  // offerPasskeyOrRedirect is stable via its own useCallback; safe to omit
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // iOS Safari freezes setInterval when the page is backgrounded (e.g. user switches
  // to Telegram app). On return, fire an immediate poll so the confirmed token is
  // picked up without waiting for the next interval tick.
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState !== "visible") return;
      const token = pendingTokenRef.current;
      if (!token) return;
      fetch(`${API_BASE}/api/webapp/auth/telegram/check?token=${token}`, { credentials: "include" })
        .then(r => r.json())
        .then(result => {
          if (result.authenticated) {
            if (pollRef.current) clearInterval(pollRef.current);
            pendingTokenRef.current = null;
            try {
              localStorage.setItem("pnptv_last_auth", "telegram");
              if (result.user?.username) {
                localStorage.setItem("pnptv_last_username", result.user.username);
                localStorage.setItem("pnptv_last_telegram_username", result.user.username);
              }
            } catch { /* ignore quota */ }
            const returnTo = new URLSearchParams(window.location.search).get("returnTo");
            finishTelegramAuth(!!result.emailNeeded, sanitizeReturnTo(returnTo) ?? "/");
          }
        })
        .catch(() => { /* interval will retry */ });
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [finishTelegramAuth]);

  // Auto-redirect already-authenticated users so they don't have to log in again.
  // Runs once on mount; skipped if there is no returnTo (user landed on /login directly).
  useEffect(() => {
    const returnTo = new URLSearchParams(window.location.search).get("returnTo");
    const safe = sanitizeReturnTo(returnTo);
    if (!safe) return;
    checkAuthStatus().then((status) => {
      if (status.authenticated) window.location.href = safe;
    }).catch(() => {});
  }, []);

  useEffect(() => {
    document.body.style.overflow = activeSheet ? "hidden" : "";
    if (!activeSheet) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setActiveSheet(null); };
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = "";
      document.removeEventListener("keydown", onKey);
    };
  }, [activeSheet]);

  // Detect post-login redirects. Fires for:
  //   - magic-link verify (?magic_verified=1) — redirects immediately, no passkey prompt.
  //     The prompt was rendered below the fold inside the landing page marketing content,
  //     making users think nothing happened after clicking the email link.
  //   - X OAuth login (?post_login=x)  — only when no email step is pending;
  //     shows the passkey prompt (user is already looking at /login from the OAuth flow).
  // Browser supports WebAuthn → show prompt (X only); otherwise proceed to the app.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const fromMagic = params.get("magic_verified") === "1";
    const fromXNoEmail = params.get("post_login") === "x" && params.get("add_email") !== "1";
    const fromGoogleNoEmail = params.get("post_login") === "google" && params.get("add_email") !== "1";
    if (!fromMagic && !fromXNoEmail && !fromGoogleNoEmail) return;

    // Clean up the query params from the URL without a reload.
    const clean = window.location.pathname;
    window.history.replaceState(null, "", clean);

    const returnTo = params.get("returnTo");
    // Intent set by /lifetime100 or other pre-auth pages — sessionStorage for same-tab
    // flows (Telegram, X OAuth), localStorage for cross-tab flows (magic-link email click).
    let intentOverride: string | null = null;
    try {
      const ss = sessionStorage.getItem("pnptv:postSignupIntent");
      const ls = !ss ? localStorage.getItem("pnptv:postSignupIntent") : null;
      const raw = ss || ls;
      if (ss) sessionStorage.removeItem("pnptv:postSignupIntent");
      if (ls) localStorage.removeItem("pnptv:postSignupIntent");
      intentOverride = raw ? sanitizeReturnTo(raw) : null;
    } catch { /* ignore */ }
    pendingRedirectRef.current = intentOverride ?? sanitizeReturnTo(returnTo) ?? "/";

    // Magic link: go straight to the app — passkey prompt is below the fold here
    // and users mistake the marketing page for "nothing happened".
    if (fromMagic) {
      window.location.href = pendingRedirectRef.current;
      return;
    }

    // After any OAuth login (Google or X), attempt to claim checkout payments
    // made before the user authenticated. Fire-and-forget; result stored in
    // sessionStorage so the toast can read it once the passkey prompt resolves.
    if (fromGoogleNoEmail || fromXNoEmail) {
      fetch("/api/checkout/claim", { method: "POST", credentials: "include" })
        .then((r) => r.json())
        .then((data: { claimed?: number[] }) => {
          if (data.claimed && data.claimed.length > 0) {
            try {
              sessionStorage.setItem("pnptv:justClaimed", String(data.claimed.length));
            } catch { /* ignore quota */ }
          }
        })
        .catch(() => {});

      // Immediately check sessionStorage in case a previous claim was stored
      // (e.g. user refreshed before the toast rendered)
      try {
        const justClaimed = sessionStorage.getItem("pnptv:justClaimed");
        if (justClaimed && parseInt(justClaimed) > 0) {
          sessionStorage.removeItem("pnptv:justClaimed");
          setClaimToast(parseInt(justClaimed));
        }
      } catch { /* ignore */ }
    }

    if (typeof window === "undefined" || !window.PublicKeyCredential) {
      window.location.href = pendingRedirectRef.current;
      return;
    }

    // For Google (and X), offer passkey registration
    setShowPasskeyPrompt(true);
    setPasskeyPromptCountdown(30);

    countdownRef.current = setInterval(() => {
      setPasskeyPromptCountdown((prev) => {
        if (prev <= 1) {
          if (countdownRef.current) clearInterval(countdownRef.current);
          window.location.href = pendingRedirectRef.current;
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const proceedAfterPrompt = useCallback(() => {
    if (countdownRef.current) clearInterval(countdownRef.current);
    setShowPasskeyPrompt(false);
    window.location.href = pendingRedirectRef.current;
  }, []);

  // Offer passkey registration after any successful auth (Telegram, registration).
  // `redirectTo` is where to send the user after they save or skip.
  const offerPasskeyOrRedirect = useCallback((redirectTo: string) => {
    pendingRedirectRef.current = redirectTo;
    hasPlatformAuthenticator().then((supported) => {
      if (!supported) {
        window.location.href = redirectTo;
        return;
      }
      setShowPasskeyPrompt(true);
      setPasskeyPromptCountdown(30);
      if (countdownRef.current) clearInterval(countdownRef.current);
      countdownRef.current = setInterval(() => {
        setPasskeyPromptCountdown((prev) => {
          if (prev <= 1) {
            if (countdownRef.current) clearInterval(countdownRef.current);
            window.location.href = pendingRedirectRef.current;
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    });
  }, []);

  const handleRegisterPasskeyAfterMagicLink = useCallback(async () => {
    if (countdownRef.current) clearInterval(countdownRef.current);
    setPasskeyRegistering(true);
    try {
      const beginRes = await passkeyRegisterBegin();
      if (!beginRes.success || !beginRes.options) {
        proceedAfterPrompt();
        return;
      }
      const opts = beginRes.options;
      const publicKey: PublicKeyCredentialCreationOptions = {
        rp: opts.rp,
        user: {
          id: b64urlToBuffer(opts.user.id),
          name: opts.user.name,
          displayName: opts.user.displayName,
        },
        challenge: b64urlToBuffer(opts.challenge),
        pubKeyCredParams: opts.pubKeyCredParams as PublicKeyCredentialParameters[],
        timeout: opts.timeout,
        attestation: (opts.attestation as AttestationConveyancePreference) || "none",
        excludeCredentials: opts.excludeCredentials?.map((c) => ({
          id: b64urlToBuffer(c.id),
          type: "public-key" as const,
          transports: c.transports as AuthenticatorTransport[] | undefined,
        })),
        authenticatorSelection: opts.authenticatorSelection
          ? {
              residentKey: (opts.authenticatorSelection.residentKey as ResidentKeyRequirement) || "preferred",
              userVerification: (opts.authenticatorSelection.userVerification as UserVerificationRequirement) || "preferred",
            }
          : undefined,
      };

      let credential: PublicKeyCredential;
      try {
        credential = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential;
      } catch {
        // User cancelled or device doesn't support it — proceed silently.
        proceedAfterPrompt();
        return;
      }
      if (!credential) { proceedAfterPrompt(); return; }

      const response = credential.response as AuthenticatorAttestationResponse;
      const serialized = {
        id: credential.id,
        rawId: bufferToB64url(credential.rawId),
        type: credential.type,
        response: {
          clientDataJSON: bufferToB64url(response.clientDataJSON),
          attestationObject: bufferToB64url(response.attestationObject),
          transports: typeof response.getTransports === "function" ? response.getTransports() : [],
        },
        clientExtensionResults: credential.getClientExtensionResults?.() || {},
      };

      await passkeyRegisterFinish({ credential: serialized, name: "My Passkey" });
    } catch {
      // Any unexpected error — proceed silently.
    } finally {
      setPasskeyRegistering(false);
      proceedAfterPrompt();
    }
  }, [proceedAfterPrompt]);

  // ── PNPtv ID — inline passkey first, magic-link as fallback ─────────────
  // The primary button drives a WebAuthn ceremony directly (passkeyBegin →
  // navigator.credentials.get → passkeyFinish). On any failure (no passkey
  // enrolled, user cancels, transport error, backend 503) we silently swap to
  // the magic-link form below so the user never lands on a password screen.
  // No redirect to Authentik is involved.
  const openMagicForm = (hint?: string) => {
    setPasskeyHint(hint || null);
    setMagicState("form");
    setMagicSendError(null);
  };

  const handleOidcLogin = async () => {
    try { localStorage.setItem("pnptv_last_auth", "pnptv_id"); } catch { /* ignore */ }

    const supportsPasskey = await hasPlatformAuthenticator();
    if (!supportsPasskey) {
      openMagicForm("This browser can't use passkeys — sign in with email instead.");
      return;
    }

    setPasskeyState("trying");
    setPasskeyHint(null);
    try {
      const challenge = await passkeyBegin();
      if (!challenge.success || !challenge.publicKey || !challenge.stateToken) {
        openMagicForm("Passkey login isn't ready right now. Sign in with email instead.");
        return;
      }

      // Convert base64url → ArrayBuffer for the WebAuthn API.
      const pk = challenge.publicKey;
      const publicKey: PublicKeyCredentialRequestOptions = {
        challenge: b64urlToBuffer(pk.challenge),
        rpId: pk.rpId,
        timeout: pk.timeout,
        userVerification: (pk.userVerification as UserVerificationRequirement | undefined) || "preferred",
        allowCredentials: pk.allowCredentials?.map((c) => ({
          id: b64urlToBuffer(c.id),
          type: "public-key" as const,
          transports: c.transports as AuthenticatorTransport[] | undefined,
        })),
      };

      let credential: PublicKeyCredential | null;
      try {
        credential = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
      } catch (err) {
        // NotAllowedError = user cancelled or no matching credential. Other
        // errors (network, TimeoutError) are also non-actionable here — fall
        // back to magic-link in every case.
        const name = (err as { name?: string })?.name || "";
        console.warn("[passkey] get() failed", name, err);
        let hint = "Passkey couldn't be used. Sign in with email instead.";
        if (name === "NotAllowedError") hint = "No passkey on this device — sign in with email instead.";
        else if (name === "SecurityError") hint = "Passkey is blocked on this browser. Sign in with email instead.";
        else if (name === "InvalidStateError") hint = "This device isn't set up for passkeys. Sign in with email instead.";
        openMagicForm(hint);
        return;
      }
      if (!credential) {
        openMagicForm("No passkey on this device — sign in with email instead.");
        return;
      }

      const response = credential.response as AuthenticatorAssertionResponse;
      const assertion = {
        id: credential.id,
        rawId: bufferToB64url(credential.rawId),
        type: credential.type,
        response: {
          clientDataJSON: bufferToB64url(response.clientDataJSON),
          authenticatorData: bufferToB64url(response.authenticatorData),
          signature: bufferToB64url(response.signature),
          userHandle: bufferToB64url(response.userHandle ?? null),
        },
        clientExtensionResults: credential.getClientExtensionResults?.() || {},
      };

      const finish = await passkeyFinish({ stateToken: challenge.stateToken, assertion });
      if (!finish.authenticated) {
        openMagicForm("Passkey didn't verify. Sign in with email instead.");
        return;
      }

      const returnTo = new URLSearchParams(window.location.search).get("returnTo");
      window.location.href = sanitizeReturnTo(returnTo) ?? "/";
    } catch {
      openMagicForm("Couldn't sign in with passkey. Sign in with email instead.");
    } finally {
      setPasskeyState("idle");
    }
  };

  // Magic-link send. Calls the PNPtv-native endpoint that mints a single-use
  // 15-min token, emails the link, and (on click) regenerates the session.
  // No user enumeration: the API always reports success, so the UI also shows
  // the same confirmation regardless of whether the address exists.
  const handleSendMagicLink = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = magicEmail.trim();
    setMagicSendError(null);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setMagicSendError("Please enter a valid email address.");
      return;
    }
    setMagicState("sending");
    try {
      await magicLinkStart(email);
      try { localStorage.setItem("pnptv_last_auth", "pnptv_id"); } catch { /* ignore */ }
      setMagicSentTo(email);
      setMagicState("sent");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "";
      if (message.toLowerCase().includes("too many")) {
        setMagicSendError("Too many requests — wait a few minutes and try again.");
      } else {
        setMagicSendError("Couldn't send the link. Please try again.");
      }
      setMagicState("form");
    }
  };

  // ── Native registration ──────────────────────────────────────────────────
  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = regEmail.trim();
    const username = regUsername.trim();
    setRegError(null);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setRegError("Please enter a valid email address.");
      return;
    }
    if (!username || !/^[a-zA-Z0-9_]{3,30}$/.test(username)) {
      setRegError("Username must be 3–30 characters (letters, numbers, underscores).");
      return;
    }
    setRegState("submitting");
    try {
      const res = await fetch(`${API_BASE}/api/webapp/auth/register`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, username }),
      });
      // Some 5xx responses lack a JSON body — never let res.json() bubble as a
      // generic "connection error" that misleads the user.
      const data = await res.json().catch(() => ({} as { error?: string }));
      if (!res.ok) {
        let msg = data.error;
        if (!msg) {
          if (res.status === 429) msg = "Too many attempts. Please wait a few minutes and try again.";
          else if (res.status === 503) msg = "Sign-up is temporarily unavailable. Please try again in a moment.";
          else if (res.status === 409) msg = "That email or username is already taken. Try signing in instead.";
          else msg = `Registration failed (error ${res.status}). Please try again.`;
        }
        setRegError(msg);
        setRegState("form");
        return;
      }
      offerPasskeyOrRedirect("/");
    } catch (err) {
      // Network-level failure (offline, DNS, Safari ITP tracker block, CORS).
      console.warn("[register] network error", err);
      setRegError("Couldn't reach the server. Check your connection and try again.");
      setRegState("form");
    }
  };

  // ── X (Twitter) OAuth ──────────────────────────────────────────────────
  // Delegates to the existing /api/webapp/auth/x/start?redirect=true flow which
  // stores PKCE state in the session and 302s to X's authorize page. On
  // successful callback the backend session is set and the user lands back on
  // `/` — with ?add_recovery_email=1 appended if this was a new signup so the
  // recovery-email step below intercepts before the app.
  const handleXLogin = () => {
    try { localStorage.setItem("pnptv_last_auth", "x"); } catch { /* ignore */ }
    window.location.href = `${API_BASE}/api/webapp/auth/x/start?redirect=true`;
  };

  // ── Recovery email (post-X-signup) ─────────────────────────────────────
  // On success we chain into the passkey prompt so the user gets both offers
  // in one sitting: email captured for magic-link/marketing, passkey saved
  // for next-time sign-in.
  const handleSubmitRecoveryEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = recoveryEmail.trim();
    setRecoveryError(null);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setRecoveryError("Please enter a valid email address.");
      return;
    }
    setRecoveryState("sending");
    try {
      const res = await addRecoveryEmail(email);
      if (!res.success) {
        setRecoveryError(res.error || "Couldn't save your email. Please try again.");
        setRecoveryState("form");
        return;
      }
      setRecoveryState("hidden");
      // Clean the URL and hand off to the passkey prompt.
      try { window.history.replaceState(null, "", window.location.pathname); } catch { /* ignore */ }
      // Honor a pre-auth intent (e.g. /lifetime100?autopay=1) if one was set before X OAuth
      let postIntentDest = "/";
      try {
        const raw = sessionStorage.getItem("pnptv:postSignupIntent");
        if (raw) { sessionStorage.removeItem("pnptv:postSignupIntent"); postIntentDest = sanitizeReturnTo(raw) ?? "/"; }
      } catch { /* ignore */ }
      offerPasskeyOrRedirect(postIntentDest);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "";
      setRecoveryError(message || "Couldn't save your email. Please try again.");
      setRecoveryState("form");
    }
  };

  const skipRecoveryEmail = () => {
    setRecoveryState("hidden");
    try { window.history.replaceState(null, "", window.location.pathname); } catch { /* ignore */ }
    let postIntentDest = "/";
    try {
      const raw = sessionStorage.getItem("pnptv:postSignupIntent");
      if (raw) { sessionStorage.removeItem("pnptv:postSignupIntent"); postIntentDest = sanitizeReturnTo(raw) ?? "/"; }
    } catch { /* ignore */ }
    offerPasskeyOrRedirect(postIntentDest);
  };

  // ── Telegram deep-link ──────────────────────────────────────────────────
  // Set "waiting" state immediately so the button changes the moment it's
  // tapped, then fetch a one-shot token, open the bot in a new tab. If the
  // popup gets blocked we surface a tap-to-open fallback link so the user
  // can continue manually instead of being stuck on a button that "did
  // nothing." Polling is independent of how the bot was opened.
  const handleTelegramLogin = async () => {
    if (tgState === "waiting") return;
    setTgError(null);
    setTgFallbackUrl(null);
    setTgState("waiting");
    try {
      const res = await fetch(`${API_BASE}/api/webapp/auth/telegram/token`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
      });
      const data = await res.json();
      if (!data.success || !data.token || !data.deepLink) {
        setTgState("error");
        setTgError("Couldn't start Telegram sign-in. Try again.");
        return;
      }
      const isValid = (url: string) => url.startsWith("https://t.me/");
      if (!isValid(data.deepLink)) {
        setTgState("error");
        setTgError("Invalid Telegram link.");
        return;
      }

      // Always surface the deep-link as a tap-to-open button. On mobile
      // Safari window.open() after an awaited fetch often returns a non-null
      // Window that is never actually shown (popup-blocker false negative),
      // leaving users with a spinner that never resolves. Showing the link
      // unconditionally guarantees a working manual path while we still
      // attempt the popup as a convenience.
      setTgFallbackUrl(data.deepLink);
      try {
        window.open(data.deepLink, "_blank", "noopener,noreferrer");
      } catch {
        // Popup blocked or sandboxed — fallback link still works.
      }

      // Poll for completion regardless of how the bot was opened.
      // pendingTokenRef lets the visibilitychange handler fire an immediate
      // poll when iOS returns focus after the user switches back from Telegram.
      pendingTokenRef.current = data.token;
      let attempts = 0;
      pollRef.current = setInterval(async () => {
        if (++attempts > 60) {
          if (pollRef.current) clearInterval(pollRef.current);
          pendingTokenRef.current = null;
          setTgState("error");
          setTgError("Telegram sign-in timed out. If you already confirmed in Telegram, tap the button again.");
          return;
        }
        try {
          const check = await fetch(`${API_BASE}/api/webapp/auth/telegram/check?token=${data.token}`, { credentials: "include" });
          const result = await check.json();
          if (!check.ok) {
            if (check.status === 429) return; // rate-limited — keep polling
            if (pollRef.current) clearInterval(pollRef.current);
            setTgState("error");
            setTgError(
              typeof result?.error === "string" && result.error
                ? `Telegram sign-in failed: ${result.error}`
                : "Telegram sign-in failed after confirmation. Try again."
            );
            return;
          }
          if (result.authenticated) {
            if (pollRef.current) clearInterval(pollRef.current);
            pendingTokenRef.current = null;
            try {
              localStorage.setItem("pnptv_last_auth", "telegram");
              if (result.user?.username) {
                localStorage.setItem("pnptv_last_username", result.user.username);
                localStorage.setItem("pnptv_last_telegram_username", result.user.username);
              }
              if (result.user?.photoUrl) {
                localStorage.setItem("pnptv_last_telegram_photo", result.user.photoUrl);
              }
            } catch { /* ignore quota */ }
            const returnTo = new URLSearchParams(window.location.search).get("returnTo");
            finishTelegramAuth(!!result.emailNeeded, sanitizeReturnTo(returnTo) ?? "/");
          }
        } catch { /* keep polling */ }
      }, 3000);
    } catch {
      setTgState("error");
      setTgError("Connection error. Try again.");
    }
  };

  const sheet = activeSheet ? sheets[activeSheet] : null;
  const showLastAuth = lastAuth === "pnptv_id" || lastAuth === "telegram" || lastAuth === "x";
  const lastAuthLabel = lastAuth === "pnptv_id" ? "Last signed in with PNPtv ID"
    : lastAuth === "telegram" ? "Last signed in with Telegram"
    : lastAuth === "x" ? "Last signed in with X"
    : null;
  const tgButtonLabel = lastTgUsername ? `Log in as ${lastTgUsername}` : "Continue with Telegram";

  return (
    <div className="bg-pnp-background min-h-screen">

      {/* Men.com Welcome Bar */}
      <div style={{ position: "relative", width: "100%", lineHeight: 0 }}>
        <a
          href="https://landing.mennetwork.com/?ats=eyJhIjoxNzYxNDQzLCJjIjo2NDYxNjAzMSwibiI6MjIsInMiOjU0MiwiZSI6OTA5NCwicCI6MTF9"
          target="_blank"
          rel="noopener noreferrer sponsored"
          style={{ display: "block" }}
        >
          <div style={{
            width: "100%",
            height: 50,
            background: "linear-gradient(90deg, #5C0020 0%, #B0003E 40%, #D4005A 60%, #B0003E 80%, #5C0020 100%)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
            position: "relative",
          }}>
            <img
              src="/broadcast/men-728x90.jpg"
              alt="Men.com exclusive promo"
              style={{ height: "100%", width: "100%", objectFit: "cover", objectPosition: "center", opacity: 0.55, position: "absolute", inset: 0 }}
            />
            <div style={{ position: "relative", zIndex: 1, display: "flex", alignItems: "center", gap: 12, padding: "0 16px" }}>
              <span style={{ color: "#fff", fontWeight: 700, fontSize: 12, letterSpacing: "0.08em", textTransform: "uppercase", textShadow: "0 1px 4px rgba(0,0,0,0.7)", whiteSpace: "nowrap" }}>
                ⚡ EXCLUSIVE PROMO — JOIN MEN.COM TODAY! ⚡
              </span>
              <span style={{
                background: "transparent",
                border: "1.5px solid #fff",
                color: "#fff",
                fontWeight: 700,
                fontSize: 11,
                letterSpacing: "0.06em",
                padding: "4px 12px",
                borderRadius: 4,
                whiteSpace: "nowrap",
                textShadow: "0 1px 4px rgba(0,0,0,0.7)",
              }}>
                CLICK HERE →
              </span>
            </div>
          </div>
        </a>
      </div>

      {/* ── STICKY HEADER — transparent-to-solid on scroll ───────────────── */}
      <StickyHeader lang={t.lang} onSignIn={scrollToAuth} topOffset={50} />

      {/* ── PUBLIC LANDING SECTIONS ──────────────────────────────────────── */}
      <PublicHero
        lang={t.lang}
        stats={stats}
        statsLoading={statsLoading}
        onJoinFree={scrollToAuth}
        onExploreClick={scrollToCreators}
      />
      <div className="my-4 flex justify-center px-4"><AdSlot slot="landing_hero" /></div>
      <HowItWorks lang={t.lang} />
      <div className="my-4 flex justify-center px-4"><AdSlot slot="outstream_video" /></div>
      <FeaturedCreators
        lang={t.lang}
        creatorCount={stats?.creators_plus != null ? Number(stats.creators_plus) : null}
        loading={statsLoading}
        ref={creatorsRef}
      />
      <Testimonials lang={t.lang} />
      <SafeSaneCommunity lang={t.lang} />

      {/* ── AUTH SECTION — anchor for "Join free" / "Sign in" CTAs ──────── */}
      <div id="auth">
        <div
          className="flex flex-col items-center px-4 py-16"
          style={{ background: "linear-gradient(180deg, #121212 0%, #0D0A14 100%)" }}
        >
          <div className="w-full max-w-xs text-center mb-8">
            <p
              className="text-[10px] font-bold uppercase tracking-[0.3em] mb-2"
              style={{ fontFamily: "'Roboto Mono', monospace", color: "#D4007A" }}
            >
              {t.lang === "es" ? "//únete" : "//join"}
            </p>
            <h2
              className="text-xl font-bold text-white"
              style={{ fontFamily: "'Ethnocentric Rg', 'Roboto Mono', monospace" }}
            >
              {t.lang === "es" ? "Grab a spot" : "Grab a spot"}
            </h2>
          </div>
        </div>
      </div>

      {/* ── AUTH WIDGET (existing — untouched) ──────────────────────────── */}
      <main ref={authRef} className="flex flex-col items-center justify-center text-center px-4 pb-16">
        <div className="w-full max-w-xs flex flex-col items-center gap-4">

          {/* ── Post-magic-link passkey prompt ────────────────────────────────
              Shown only when the user just authenticated via magic link.
              Replaces the entire login form with a single-action card. */}
          {showPasskeyPrompt && (
            <div className="w-full flex flex-col items-center gap-5">
              <img src="/logo-login-800.webp" alt="PNPtv!" className="w-48 h-auto object-contain" style={{ aspectRatio: "6581 / 2141" }} />

              <div
                className="w-full rounded-2xl p-5 text-left space-y-4"
                style={{
                  background: "rgba(34,197,94,0.07)",
                  border: "1px solid rgba(34,197,94,0.25)",
                }}
              >
                {/* Header row */}
                <div className="flex items-center gap-2.5">
                  <div
                    className="w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0"
                    style={{ background: "rgba(34,197,94,0.15)" }}
                  >
                    <svg className="w-5 h-5" style={{ color: "#4ade80" }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                    </svg>
                  </div>
                  <div>
                    <p className="text-sm font-bold text-white">Signed in!</p>
                    <p className="text-[11px]" style={{ color: "#4ade80" }}>
                      {isThirdPartyPostLogin ? "Welcome to PNPtv." : "Your email link worked."}
                    </p>
                  </div>
                </div>

                {/* Pitch */}
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-white">Skip the email next time — use {biometricLabel}</p>
                  <p className="text-xs leading-relaxed" style={{ color: "var(--pnp-text-secondary)" }}>
                    Save a passkey now and sign in instantly with {biometricLabel}. No passwords, no links.
                  </p>
                </div>

                {/* Actions */}
                <div className="flex flex-col gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleRegisterPasskeyAfterMagicLink}
                    disabled={passkeyRegistering}
                    className="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl text-sm font-bold text-white transition-all hover:brightness-110 active:scale-[0.98] disabled:opacity-70"
                    style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
                  >
                    {passkeyRegistering ? (
                      <Spinner />
                    ) : (
                      <svg className="w-4 h-4 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z" />
                      </svg>
                    )}
                    {passkeyRegistering ? "Setting up…" : `Yes, use ${biometricLabel}`}
                  </button>
                  <button
                    type="button"
                    onClick={proceedAfterPrompt}
                    disabled={passkeyRegistering}
                    className="w-full py-2.5 rounded-xl text-xs font-semibold transition-colors disabled:opacity-50"
                    style={{ color: "var(--pnp-text-secondary)", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}
                  >
                    Not now, go to app
                  </button>
                </div>

                {/* Auto-proceed countdown */}
                {!passkeyRegistering && (
                  <p className="text-[10px] text-center" style={{ color: "var(--pnp-text-secondary)" }}>
                    Skipping automatically in {passkeyPromptCountdown}s…
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Recovery-email step — shown right after a brand-new X signup
              (which doesn't return an email in scope) so the user keeps a
              recovery method if X access is ever revoked. */}
          {!showPasskeyPrompt && recoveryState !== "hidden" && (
            <div className="w-full flex flex-col items-center gap-5">
              <img src="/logo-login-800.webp" alt="PNPtv!" className="w-48 h-auto object-contain" style={{ aspectRatio: "6581 / 2141" }} />

              <div className="w-full rounded-2xl p-5 text-left space-y-4" style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}>
                <div className="space-y-1">
                  <p className="text-sm font-bold text-white">Add your email</p>
                  <p className="text-xs leading-relaxed" style={{ color: "var(--pnp-text-secondary)" }}>
                    {postLoginSource === "telegram" ? "You signed in with Telegram" : "You signed in with X"} —
                    we don't have your email yet. Add it so you can sign in via
                    magic-link if that ever disconnects, and get launch news +
                    creator drops. We won't spam.
                  </p>
                </div>

                <form onSubmit={handleSubmitRecoveryEmail} className="space-y-2" noValidate>
                  <input id="pnp-landingpage-1"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    value={recoveryEmail}
                    onChange={(e) => { setRecoveryEmail(e.target.value); setRecoveryError(null); }}
                    placeholder="your@email.com"
                    aria-label="Email"
                    aria-invalid={!!recoveryError}
                    disabled={recoveryState === "sending"}
                    autoFocus
                    className="w-full py-3 px-4 rounded-xl text-sm text-white placeholder:text-white/40 focus:outline-none focus:ring-2 transition-all disabled:opacity-60"
                    style={{ background: "rgba(255,255,255,0.06)", border: recoveryError ? "1px solid #ef4444" : "1px solid rgba(255,255,255,0.1)", fontSize: "16px" }}
                  />
                  {recoveryError && <p className="text-xs text-red-400 px-1 text-left">{recoveryError}</p>}
                  <button
                    type="submit"
                    disabled={recoveryState === "sending" || !recoveryEmail.trim()}
                    className="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl text-sm font-bold text-white transition-all hover:brightness-110 active:scale-[0.98] disabled:opacity-60"
                    style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
                  >
                    {recoveryState === "sending" ? <Spinner /> : "Save & continue"}
                  </button>
                </form>

                <button
                  type="button"
                  onClick={skipRecoveryEmail}
                  disabled={recoveryState === "sending"}
                  className="w-full py-2.5 rounded-xl text-xs font-semibold transition-colors disabled:opacity-50"
                  style={{ color: "var(--pnp-text-secondary)", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}
                >
                  Skip for now
                </button>
              </div>
            </div>
          )}

          {/* All login UI is hidden while the passkey prompt is shown */}
          {!showPasskeyPrompt && recoveryState === "hidden" && (<>

          {/* Logo */}
          <img src="/logo-login.png" alt="PNPtv!" className="w-56 h-auto" />

          {/* Tagline */}
          <p className="text-xs font-bold uppercase tracking-[0.25em] text-pnp-accent">
            The Queer PNP Community
          </p>
          <p className="text-[10px] text-pnp-textSecondary/60 tracking-wide -mt-2">
            Private Community · Members Only · Age Verified
          </p>

          {/* Performer focus banner — LATAM redirect with ?focus=performer */}
          {performerFocus && (
            <div className="w-full rounded-2xl border border-pnp-accent/30 bg-gradient-to-br from-pink-500/10 via-purple-500/10 to-orange-500/10 p-4 space-y-3 text-left">
              <div className="flex items-center gap-2">
                <span className="text-xl">🎬</span>
                <p className="text-xs font-bold uppercase tracking-widest text-gradient">
                  {performerCountry === "CO" ? "Colombia · Only performers" : "Only performers in your region"}
                </p>
              </div>
              <p className="text-[13px] leading-relaxed text-white font-medium">
                The full PNPtv app isn't available here yet — but you can apply to become a performer.
              </p>
              <Link
                to="/become-a-model"
                className="btn-gradient block w-full text-center py-3 rounded-xl text-sm font-bold text-white hover:opacity-90 active:scale-[0.98] transition-all"
              >
                Become a Performer →
              </Link>
            </div>
          )}

          {/* OIDC error banner */}
          {oidcError && (
            <div className="w-full flex items-start gap-2 px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/20 text-left">
              <svg className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
              </svg>
              <p className="text-xs text-red-300 flex-1">
                {oidcError === "access_denied" ? "Access was denied. Please try again." :
                 oidcError === "session_expired" ? "Session expired. Please try again." :
                 "Sign-in failed. Please try again."}
              </p>
              <button onClick={() => setOidcError(null)} className="text-red-400 hover:text-red-300" aria-label="Dismiss error">
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          )}

          {/* Session-expired banner (?reason=session_expired from socket event) */}
          {reasonBanner === "session_expired" && (
            <div className="w-full flex items-start gap-2 px-3 py-2 rounded-lg bg-yellow-500/10 border border-yellow-500/20 text-left">
              <svg className="w-4 h-4 text-yellow-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2m6-2a10 10 0 11-20 0 10 10 0 0120 0z" />
              </svg>
              <p className="text-xs text-yellow-300 flex-1">Your session expired. Sign in again to continue.</p>
              <button onClick={() => setReasonBanner(null)} className="text-yellow-400 hover:text-yellow-300" aria-label="Dismiss">
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          )}

          {/* Magic-link verify error banner (?magic_error=...) */}
          {magicError && (
            <div className="w-full flex flex-col gap-2 px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/20 text-left">
              <div className="flex items-start gap-2">
                <svg className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
                </svg>
                <p className="text-xs text-red-300 flex-1">
                  {magicError === "expired" ? "That sign-in link expired." :
                   magicError === "user_gone" ? "That account no longer exists." :
                   magicError === "invalid" || magicError === "missing" ? "That link is invalid." :
                   "Sign-in failed."}
                </p>
                <button onClick={() => setMagicError(null)} className="text-red-400 hover:text-red-300" aria-label="Dismiss error">
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              {magicError !== "user_gone" && (
                <button
                  type="button"
                  onClick={() => { setMagicError(null); setMagicState("form"); setMagicSendError(null); }}
                  className="text-xs text-red-300 hover:text-white underline text-left transition-colors ml-6"
                >
                  Send a new sign-in link →
                </button>
              )}
            </div>
          )}

          {/* Last sign-in hint (returning users only) */}
          {showLastAuth && (
            <p className="text-xs text-pnp-textSecondary -mb-2">{lastAuthLabel}</p>
          )}

          {/* PRIMARY: Continue with PNPtv ID — inline passkey ceremony, falls
              back to the magic-link form below on any failure */}
          <button
            onClick={handleOidcLogin}
            disabled={passkeyState === "trying"}
            className="w-full flex items-center justify-center gap-2.5 px-4 py-3.5 rounded-xl text-sm font-bold uppercase tracking-wide text-white transition-all hover:brightness-110 active:scale-[0.98] disabled:opacity-80"
            style={{ background: "linear-gradient(135deg, #D4007A, #E69138)", boxShadow: "0 0 24px rgba(212, 0, 122, 0.35)" }}
          >
            {passkeyState === "trying" ? <Spinner /> : (
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="w-5 h-5 flex-shrink-0" aria-hidden="true">
                <path fillRule="evenodd" d="M12 1.5a5.25 5.25 0 00-5.25 5.25v3a3 3 0 00-3 3v6.75a3 3 0 003 3h10.5a3 3 0 003-3v-6.75a3 3 0 00-3-3v-3c0-2.9-2.35-5.25-5.25-5.25zm3.75 8.25v-3a3.75 3.75 0 10-7.5 0v3h7.5z" clipRule="evenodd" />
              </svg>
            )}
            {passkeyState === "trying" ? "Verifying passkey…" : "Continue with PNPtv ID"}
          </button>

          {/* Magic-link fallback (always — useful when WebAuthn isn't set up
              for the account, or the user is on a device without a passkey) */}
          {magicState === "hidden" && (
            <button
              type="button"
              onClick={() => { setMagicState("form"); setMagicSendError(null); }}
              className="text-xs text-pnp-textSecondary hover:text-white underline transition-colors -mt-2"
            >
              Email me a sign-in link instead
            </button>
          )}

          {(magicState === "form" || magicState === "sending") && passkeyHint && (
            <div
              className="w-full rounded-xl px-3 py-2 text-[11px] text-left -mt-1"
              style={{
                background: "rgba(255,255,255,0.04)",
                border: "1px solid rgba(255,255,255,0.08)",
                color: "var(--pnp-text-secondary)",
              }}
            >
              {passkeyHint}
            </div>
          )}

          {(magicState === "form" || magicState === "sending") && (
            <form onSubmit={handleSendMagicLink} className="w-full space-y-2 -mt-1" noValidate>
              <input id="pnp-landingpage-2"
                type="email"
                inputMode="email"
                autoComplete="email"
                value={magicEmail}
                onChange={(e) => { setMagicEmail(e.target.value); setMagicSendError(null); }}
                placeholder="your@email.com"
                aria-label="Email address"
                aria-invalid={!!magicSendError}
                disabled={magicState === "sending"}
                autoFocus
                className="w-full py-3 px-4 rounded-xl text-sm text-white placeholder:text-white/40 focus:outline-none focus:ring-2 transition-all disabled:opacity-60"
                style={{
                  background: "rgba(255,255,255,0.06)",
                  border: magicSendError ? "1px solid #ef4444" : "1px solid rgba(255,255,255,0.1)",
                  fontSize: "16px",
                }}
              />
              {magicSendError && (
                <p className="text-xs text-red-400 px-1 text-left">{magicSendError}</p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => { setMagicState("hidden"); setMagicEmail(""); setMagicSendError(null); setPasskeyHint(null); }}
                  disabled={magicState === "sending"}
                  className="px-4 py-3 rounded-xl text-xs font-semibold text-pnp-textSecondary hover:text-white transition-colors disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={magicState === "sending" || !magicEmail.trim()}
                  className="flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl font-semibold text-sm text-white transition-all hover:brightness-110 active:scale-[0.98] disabled:opacity-60 disabled:cursor-not-allowed"
                  style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
                >
                  {magicState === "sending" ? <Spinner /> : "Send sign-in link"}
                </button>
              </div>
            </form>
          )}

          {magicState === "sent" && magicSentTo && (
            <div
              className="w-full rounded-xl p-3 text-xs text-left -mt-1"
              style={{
                background: "rgba(34,197,94,0.1)",
                border: "1px solid rgba(34,197,94,0.3)",
                color: "#86efac",
              }}
            >
              <p className="font-semibold mb-1">Check your email.</p>
              <p className="text-[11px] leading-relaxed" style={{ color: "rgba(134,239,172,0.85)" }}>
                If <strong>{magicSentTo}</strong> is linked to a PNPtv! account,
                you'll receive a sign-in link shortly. It expires in 15 minutes
                and can only be used once.
              </p>
              <p className="text-[11px] leading-relaxed mt-1" style={{ color: "rgba(134,239,172,0.7)" }}>
                Nothing arrived? Your account may use a different email, or try
                signing in with Telegram instead.
              </p>
              <button
                type="button"
                onClick={() => { setMagicState("hidden"); setMagicEmail(""); setMagicSentTo(null); setPasskeyHint(null); }}
                className="text-[11px] underline mt-2 hover:opacity-80"
              >
                Use a different email
              </button>
            </div>
          )}

          {/* OR divider */}
          <div className="w-full flex items-center gap-3">
            <div className="flex-1 h-px bg-white/10" />
            <span className="text-[10px] text-pnp-textSecondary uppercase tracking-widest">or</span>
            <div className="flex-1 h-px bg-white/10" />
          </div>

          {/* SECONDARY: Telegram (deep-link, no widget — works with ad blockers) */}
          <div className="w-full flex items-center gap-2">
            <button
              onClick={handleTelegramLogin}
              disabled={tgState === "waiting"}
              className="flex-1 min-w-0 flex items-center justify-center gap-2.5 px-4 py-3 rounded-xl text-sm font-bold text-white transition-all hover:brightness-110 active:scale-[0.98] disabled:opacity-70"
              style={{ background: "#229ED9", boxShadow: "0 0 16px rgba(34, 158, 217, 0.35)" }}
            >
              {tgState === "waiting" ? <Spinner /> : (
                <svg className="w-5 h-5 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z" />
                </svg>
              )}
              <span className="truncate">{tgState === "waiting" ? "Waiting for Telegram…" : tgButtonLabel}</span>
            </button>
            {lastTgPhoto && (
              <img
                src={lastTgPhoto}
                alt={lastTgUsername || "Telegram avatar"}
                className="w-12 h-12 rounded-full border border-white/15 flex-shrink-0 object-cover"
                onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
                referrerPolicy="no-referrer"
              />
            )}
          </div>

          {tgState === "error" && tgError && (
            <p className="text-xs text-red-400 text-center -mt-2">{tgError}</p>
          )}

          {/* Always-visible deep-link fallback while we wait. Mobile Safari
              and many in-app browsers silently swallow window.open() — a
              tappable link/button is the only reliable path. */}
          {tgState === "waiting" && tgFallbackUrl && (
            <a
              href={tgFallbackUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold text-white transition-all hover:brightness-110 active:scale-[0.98]"
              style={{
                background: "rgba(34,158,217,0.18)",
                border: "1px solid rgba(34,158,217,0.50)",
              }}
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z" />
              </svg>
              <span>Open Telegram to finish sign-in →</span>
            </a>
          )}

          {/* Google OAuth login */}
          <button
            onClick={() => {
              if (googleLoading) return;
              setGoogleLoading(true);
              try { localStorage.setItem("pnptv_last_auth", "google"); } catch { /* ignore */ }
              window.location.href = `${API_BASE}/api/webapp/auth/google/start?returnTo=${encodeURIComponent(window.location.href)}`;
            }}
            disabled={googleLoading}
            aria-label={t.lang === "es" ? "Continuar con Google" : "Continue with Google"}
            className="w-full flex items-center justify-center gap-2.5 px-4 py-3 rounded-xl text-sm font-bold transition-all hover:brightness-95 active:scale-[0.98] disabled:opacity-70 disabled:cursor-not-allowed"
            style={{ background: "#fff", border: "1px solid rgba(0,0,0,0.12)", color: "#1a1a1a" }}
          >
            {googleLoading ? (
              <div className="w-4 h-4 border-2 rounded-full animate-spin flex-shrink-0" style={{ borderColor: "#D4007A", borderTopColor: "transparent" }} aria-hidden="true" />
            ) : (
              <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
                <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
                <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05"/>
                <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
              </svg>
            )}
            <span>{googleLoading ? (t.lang === "es" ? "Redirigiendo…" : "Redirecting…") : (t.lang === "es" ? "Continuar con Google" : "Continue with Google")}</span>
          </button>

          {/* TERTIARY: Continue with X — reuses existing /api/webapp/auth/x/start
              flow. Backend auto-creates the user on first sign-in and, when a
              recovery email is missing, redirects to /login?add_recovery_email=1
              which triggers the mini-step above before letting them enter. */}
          <button
            onClick={handleXLogin}
            className="w-full flex items-center justify-center gap-2.5 px-4 py-3 rounded-xl text-sm font-bold text-white transition-all hover:brightness-110 active:scale-[0.98]"
            style={{ background: "#000", border: "1px solid rgba(255,255,255,0.15)" }}
          >
            <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
            </svg>
            <span>Continue with X</span>
          </button>

          {/* No account → inline registration form */}
          {regState === "hidden" && (
            <p className="text-xs text-pnp-textSecondary">
              No account?{" "}
              <button
                type="button"
                onClick={() => { setRegState("form"); setRegError(null); }}
                className="font-semibold underline text-pnp-accent hover:brightness-125 transition-all"
              >
                Create one
              </button>
            </p>
          )}

          {(regState === "form" || regState === "submitting") && (
            <form onSubmit={handleRegister} className="w-full space-y-2" noValidate>
              <p className="text-xs font-semibold text-white text-center">Create your account</p>
              <input id="pnp-landingpage-3"
                type="email"
                inputMode="email"
                autoComplete="email"
                value={regEmail}
                onChange={(e) => { setRegEmail(e.target.value); setRegError(null); }}
                placeholder="Email address"
                aria-label="Email address"
                disabled={regState === "submitting"}
                autoFocus
                className="w-full py-3 px-4 rounded-xl text-sm text-white placeholder:text-white/40 focus:outline-none focus:ring-2 transition-all disabled:opacity-60"
                style={{ background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.1)", fontSize: "16px" }}
              />
              <input id="pnp-landingpage-4"
                type="text"
                autoComplete="username"
                value={regUsername}
                onChange={(e) => { setRegUsername(e.target.value.replace(/[^a-zA-Z0-9_]/g, "")); setRegError(null); }}
                placeholder="Username (letters, numbers, _)"
                aria-label="Username"
                disabled={regState === "submitting"}
                className="w-full py-3 px-4 rounded-xl text-sm text-white placeholder:text-white/40 focus:outline-none focus:ring-2 transition-all disabled:opacity-60"
                style={{ background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.1)", fontSize: "16px" }}
              />
              {regError && <p className="text-xs text-red-400 px-1 text-left">{regError}</p>}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => { setRegState("hidden"); setRegEmail(""); setRegUsername(""); setRegError(null); }}
                  disabled={regState === "submitting"}
                  className="px-4 py-3 rounded-xl text-xs font-semibold text-pnp-textSecondary hover:text-white transition-colors disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={regState === "submitting"}
                  className="flex-1 flex items-center justify-center gap-2 py-3 px-4 rounded-xl font-semibold text-sm text-white transition-all hover:brightness-110 active:scale-[0.98] disabled:opacity-60 disabled:cursor-not-allowed"
                  style={{ background: "linear-gradient(135deg, #D4007A, #E69138)" }}
                >
                  {regState === "submitting" ? <Spinner /> : "Create account"}
                </button>
              </div>
              <p className="text-[10px] text-white/30 text-center">
                By creating an account you agree to our{" "}
                <a href="/terms" className="underline hover:text-white/50">Terms</a>
                {" "}and{" "}
                <a href="/privacy" className="underline hover:text-white/50">Privacy Policy</a>.
              </p>
            </form>
          )}

          </>)}

        </div>
      </main>

      {/* ── BOTTOM BAR ──────────────────────────────────────────────────────── */}
      <div className="glass-nav border-t border-pnp-border flex-shrink-0">
        {/* Carousel nav */}
        <nav className="overflow-x-auto no-scrollbar" aria-label="Explore PNPtv">
          <div className="flex items-center gap-2 px-4 h-12 w-max">
            {navItems.map(item => (
              <button
                key={item.id}
                onClick={() => setActiveSheet(activeSheet === item.id ? null : item.id)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all duration-150 flex-shrink-0 border ${
                  activeSheet === item.id
                    ? "btn-gradient border-transparent text-white"
                    : "border-pnp-border text-pnp-textSecondary hover:text-white hover:border-white/30"
                }`}
              >
                <span>{item.emoji}</span>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </nav>

        {/* Legal links */}
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 px-4 py-2 border-t border-pnp-border safe-area-bottom">
          {legalLinks.map(l => (
            <a key={l.href} href={l.href} className="text-[10px] text-pnp-textSecondary/40 hover:text-pnp-textSecondary transition-colors whitespace-nowrap">
              {l.label}
            </a>
          ))}
        </div>
      </div>

      {/* ── BOTTOM SHEET ────────────────────────────────────────────────────── */}
      {sheet && (
        <>
          <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm" onClick={() => setActiveSheet(null)} aria-hidden="true" />
          <div
            className="fixed bottom-0 left-0 right-0 z-50 glass-nav border-t border-pnp-border rounded-t-2xl overflow-y-auto animate-fade-in-up"
            style={{ maxHeight: "70dvh", animationDuration: "0.2s" }}
            role="dialog"
            aria-modal="true"
            aria-label={sheet.title}
          >
            {/* Handle */}
            <div className="flex justify-center pt-3 pb-1 flex-shrink-0">
              <div className="w-10 h-1 rounded-full bg-pnp-border" />
            </div>

            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-pnp-border sticky top-0 glass-nav">
              <div className="flex items-center gap-2">
                <span className="text-xl">{sheet.emoji}</span>
                <h2 className="text-sm font-bold text-white">{sheet.title}</h2>
              </div>
              <button onClick={() => setActiveSheet(null)} className="p-1.5 rounded-xl text-pnp-textSecondary hover:text-white hover:bg-pnp-surface transition-colors" aria-label="Close">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Content */}
            <div className="px-4 py-4">{sheet.body}</div>

            {/* CTA */}
            <div className="px-4 pb-6">
              <Link to="/join" onClick={() => setActiveSheet(null)} className="btn-gradient block w-full text-center py-3 rounded-xl text-sm font-bold text-white">
                Join free →
              </Link>
            </div>
          </div>
        </>
      )}

      {/* ── PUBLIC FOOTER ────────────────────────────────────────────────── */}
      <PublicFooter lang={t.lang} />

      {/* ── PAYMENT APPLIED TOAST ────────────────────────────────────────── */}
      {claimToast !== null && (
        <div
          className="fixed bottom-6 right-4 z-50 rounded-xl px-4 py-3 shadow-xl max-w-xs text-sm"
          style={{ background: "rgba(20,83,45,0.92)", border: "1px solid rgba(74,222,128,0.35)" }}
          role="status"
          aria-live="polite"
        >
          <div className="font-semibold text-green-100">
            {t.lang === "es" ? "Acceso concedido" : "Access granted"}
          </div>
          <div className="text-xs mt-0.5" style={{ color: "#86efac" }}>
            {claimToast === 1
              ? (t.lang === "es" ? "Tu pago fue aplicado a tu cuenta." : "Your payment was applied to your account.")
              : (t.lang === "es" ? `${claimToast} pagos fueron aplicados a tu cuenta.` : `${claimToast} payments were applied to your account.`)}
          </div>
        </div>
      )}
    </div>
  );
}

export default LandingPage;
