import React, { lazy, Suspense, useEffect, useRef, useState } from "react";

const LazyCheckout = lazy(() => import("@/pages/Checkout"));
const LazyDonate = lazy(() => import("@/pages/Donate"));
import { RouterProvider } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import { PrivyProvider, usePrivy, useWallets } from "@privy-io/react-auth";
import { linkPrivyIdentity, getLinkedWallet } from "@/lib/api";
import { PREFERRED_WALLET_KEY } from "@/components/payments/PayInWalletChips";
import * as Sentry from "@sentry/react";
import { base, mainnet } from "viem/chains";
import { AuthProvider } from "@/hooks/useAuth";
import { TelegramOpenInBrowserBanner } from "@/components/telegram/TelegramOpenInBrowserBanner";
import { NotificationProvider } from "@/hooks/useNotifications";
import { MusicPlayerProvider } from "@/hooks/useMusicPlayer";
import { MainStageProvider } from "@/components/mainstage/MainStageProvider";
import { PresenceProvider } from "@/hooks/usePresence";
import { FloatingCallProvider } from "@/context/FloatingCallContext";
import { BuyRushProvider } from "@/context/BuyRushContext";
import { CategoryLauncherProvider } from "@/context/CategoryLauncherContext";
import { FloatingCallOverlay } from "@/components/call/FloatingCallOverlay";
import { MiniPlayerProvider } from "@/context/MiniPlayerContext";
import { MiniPlayer } from "@/components/MiniPlayer";
import { router } from "@/router";
import { useI18n } from "@/lib/i18n";
import ErrorBoundary from "@/components/ErrorBoundary";
import { NotificationPermissionPrompt } from "@/components/NotificationPermissionPrompt";
import { PermissionOnboarding } from "@/components/PermissionOnboarding";
import { InstallPill } from "@/components/InstallPill";
import { PushNotificationPill } from "@/components/PushNotificationPill";
import { IosPwaInstallBanner } from "@/components/IosPwaInstallBanner";
import { PushInterstitial } from "@/components/PushInterstitial";
import { FlashOfferBanner } from "@/components/FlashOfferBanner";
import { UnlinkTelegramNudge } from "@/components/UnlinkTelegramNudge";
import { subscribeToPush } from "@/lib/pushNotifications";
import { UpdateAvailableModal } from "@/components/UpdateAvailableModal";
import { useAuth } from "@/hooks/useAuth";
import { useTier } from "@/hooks/useTier";
import { getSocket, connectSocket, disconnectSocket } from "@/lib/socket";
import { redeemReferralCode, checkAuthStatus, attributePartnerGroup, ApiError, dismissFoundersPopup, dismissYear50Popup } from "@/lib/api";
import { WalletPayCard } from "@/components/payments/PayInWalletChips";


const REFERRAL_STORAGE_KEY = "pnptv:pendingRef";

// Capture a ?ref=<code> from the landing URL on any path (not only /join),
// store it in localStorage, and redeem it as soon as the user is
// authenticated. Idempotent — only fires once per page load.
// Returns { primeGranted } so AppOverlays can surface the success banner.
function useReferralCapture() {
  const { isAuthenticated, refreshUser } = useAuth();
  const redeemedRef = useRef(false);
  const [primeGranted, setPrimeGranted] = useState(false);

  // 1. On first mount, read the URL once and persist any ?ref= for later.
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const ref = params.get("ref");
      if (ref && ref.trim()) {
        localStorage.setItem(REFERRAL_STORAGE_KEY, ref.trim().toUpperCase());
      }
    } catch (_) {
      /* localStorage / URL parse failure — non-critical */
    }
  }, []);

  // 2. When the user is authenticated, redeem any stored code exactly once.
  useEffect(() => {
    if (!isAuthenticated || redeemedRef.current) return;
    let code: string | null = null;
    try {
      code = localStorage.getItem(REFERRAL_STORAGE_KEY);
    } catch (_) {
      return;
    }
    if (!code) return;
    redeemedRef.current = true;
    try {
      localStorage.removeItem(REFERRAL_STORAGE_KEY);
    } catch (_) { /* ignore */ }
    redeemReferralCode(code).then(
      (result) => {
        // eslint-disable-next-line no-console
        console.info("[referral] redeemed", { code, result });
        if (result?.primeGranted) {
          setPrimeGranted(true);
          // Refresh session so PRIME tier badge appears immediately.
          refreshUser().catch(() => {});
        }
      },
      (err) => {
        // eslint-disable-next-line no-console
        console.error("[referral] redemption failed", { code, error: err?.message || err });
      }
    );
  }, [isAuthenticated]); // eslint-disable-line react-hooks/exhaustive-deps

  return { primeGranted, dismissPrime: () => setPrimeGranted(false) };
}


// Attribute the current user to a partner group once after login.
// The backend sets a short-lived cookie when they land on /join/{slug}.
// This call is completely silent — no UI feedback, no loading state.
function usePartnerGroupAttribution() {
  const { isAuthenticated } = useAuth();
  const attributedRef = useRef(false);

  useEffect(() => {
    if (!isAuthenticated || attributedRef.current) return;
    attributedRef.current = true;
    attributePartnerGroup().catch(() => {});
  }, [isAuthenticated]);
}

function useDocumentDir() {
  const { lang } = useI18n();
  useEffect(() => {
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
    document.documentElement.lang = lang;
  }, [lang]);
}

function useNavigationDiagnostics() {
  useEffect(() => {
    if (typeof window === "undefined") return;

    const dispatchNav = (kind: string, extra: Record<string, unknown> = {}) => {
      window.dispatchEvent(new CustomEvent("pnptv:navigation", {
        detail: {
          kind,
          href: window.location.href,
          pathname: window.location.pathname,
          ...extra,
        },
      }));
    };

    const origPushState = window.history.pushState.bind(window.history);
    const origReplaceState = window.history.replaceState.bind(window.history);

    window.history.pushState = function (...args) {
      const prevPath = window.location.pathname;
      const ret = origPushState(...args);
      dispatchNav("pushState", { prevPath, nextPath: window.location.pathname });
      return ret;
    };

    window.history.replaceState = function (...args) {
      const prevPath = window.location.pathname;
      const ret = origReplaceState(...args);
      dispatchNav("replaceState", { prevPath, nextPath: window.location.pathname });
      return ret;
    };

    const onPopState = () => {
      dispatchNav("popstate");
    };

    window.addEventListener("popstate", onPopState);

    return () => {
      window.history.pushState = origPushState;
      window.history.replaceState = origReplaceState;
      window.removeEventListener("popstate", onPopState);
    };
  }, []);
}

// ── Screen capture audit hook ─────────────────────────────────────────────────
// Layer 2: screen-share detection (informational only — never blocks content).
// Uses the Capture Handle API (Chrome 116+) which no-ops silently on other
// browsers, plus a visibilitychange listener that fires a fire-and-forget
// audit POST so the backend can log potential screen-recording sessions.
function useScreenCaptureGuard() {
  useEffect(() => {
    // Capture Handle Config — informs the browser this tab is screen-capture
    // aware. Permitted origins is empty so no other origin can observe the handle.
    try {
      if (
        navigator.mediaDevices &&
        typeof (navigator.mediaDevices as unknown as { setCaptureHandleConfig?: (cfg: unknown) => void }).setCaptureHandleConfig === "function"
      ) {
        (navigator.mediaDevices as unknown as { setCaptureHandleConfig: (cfg: unknown) => void })
          .setCaptureHandleConfig({
            handle: crypto.randomUUID(),
            exposeOrigin: false,
            permittedOrigins: [],
          });
      }
    } catch {
      // No-op — API not available or permission denied.
    }

    // Visibility change: log hide events as an audit trail.
    // Also fires on normal tab switches — that is expected and acceptable.
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        const payload = JSON.stringify({ ts: Date.now() });
        // sendBeacon survives page unload without server-side "request aborted" noise.
        try {
          const blob = new Blob([payload], { type: "application/json" });
          if (!navigator.sendBeacon?.("/api/webapp/analytics/visibility-hide", blob)) {
            fetch("/api/webapp/analytics/visibility-hide", {
              method: "POST",
              credentials: "include",
              keepalive: true,
              headers: { "Content-Type": "application/json" },
              body: payload,
            }).catch(() => {});
          }
        } catch {
          // No-op — best-effort audit only.
        }
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
}

// SW updates now apply silently after a 5s grace period (see main.tsx).
// No banner — user does not need to take any action.

type IncomingDmCall = {
  callId: string;
  roomName: string;
  callerId: string;
  calleeId: string;
  callerName: string;
  callerUsername: string | null;
  callerAvatar: string | null;
};

function useGlobalSocketEvents() {
  const { isAuthenticated, logout, user } = useAuth();
  const [suspendedMsg, setSuspendedMsg] = useState<string | null>(null);
  const [incomingCall, setIncomingCall] = useState<IncomingDmCall | null>(null);
  const callDismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isAuthenticated) return;
    const socket = connectSocket();

    const onSessionExpired = async () => {
      // The socket revalidation loop kicked us — but a transient Redis blip or
      // cookie hiccup can fire this even when the HTTP session is still valid.
      // Double-check with a real API call before yanking the user to /login.
      try {
        const status = await checkAuthStatus();
        if (status.authenticated) {
          // False alarm — reconnect the socket and stay put.
          getSocket().connect();
          return;
        }
      } catch (err) {
        // Network error → don't kick either; only a hard 401 counts.
        if (!(err instanceof ApiError && err.status === 401)) return;
      }
      disconnectSocket();
      window.location.href = "/login?reason=session_expired";
    };

    const onSuspended = (data: { message?: string }) => {
      disconnectSocket();
      setSuspendedMsg(data?.message || "Your account has been suspended.");
      setTimeout(() => {
        if (logout) logout();
        window.location.href = "/login?reason=suspended";
      }, 4000);
    };

    const onDmCallIncoming = (data: IncomingDmCall) => {
      const myId = user?.dbId ?? user?.id ?? "";
      if (myId && String(data.calleeId) !== String(myId)) return;
      setIncomingCall(data);
      if (callDismissTimer.current) clearTimeout(callDismissTimer.current);
      callDismissTimer.current = setTimeout(() => {
        setIncomingCall(null);
        callDismissTimer.current = null;
      }, 45_000);
    };

    const onDmCallMissed = () => {
      setIncomingCall(null);
      if (callDismissTimer.current) { clearTimeout(callDismissTimer.current); callDismissTimer.current = null; }
    };

    const onAppReload = () => window.location.reload();

    socket.on("auth:session_expired", onSessionExpired);
    socket.on("auth:suspended", onSuspended);
    socket.on("dm:call:incoming", onDmCallIncoming);
    socket.on("dm:call:missed", onDmCallMissed);
    socket.on("app:reload", onAppReload);
    return () => {
      socket.off("auth:session_expired", onSessionExpired);
      socket.off("auth:suspended", onSuspended);
      socket.off("dm:call:incoming", onDmCallIncoming);
      socket.off("dm:call:missed", onDmCallMissed);
      socket.off("app:reload", onAppReload);
    };
  }, [isAuthenticated, logout, user?.dbId, user?.id]);

  const dismissIncomingCall = () => {
    setIncomingCall(null);
    if (callDismissTimer.current) { clearTimeout(callDismissTimer.current); callDismissTimer.current = null; }
  };

  return { suspendedMsg, incomingCall, dismissIncomingCall };
}

// Watches usePrivy().ready and reports a breadcrumb + Sentry warning if the
// SDK doesn't initialize within 5s — the fingerprint for a bad VITE_PRIVY_APP_ID,
// a Privy dashboard misconfig, or CORS/CSP blocking privy.io. Renders nothing.
function PrivyReadinessBreadcrumb() {
  const { ready } = usePrivy();
  useEffect(() => {
    if (ready) return;
    const t = setTimeout(() => {
      // eslint-disable-next-line no-console
      console.warn("[Privy] SDK not ready after 5s — check VITE_PRIVY_APP_ID + dashboard config");
      Sentry.captureMessage("Privy SDK not ready after 5s", { level: "warning" });
    }, 5000);
    return () => clearTimeout(t);
  }, [ready]);
  return null;
}

// Fires linkPrivyIdentity() once per browser session when Privy authenticates
// and an embedded wallet exists. Backfills users.privy_id + users.wallet_address
// on the pnptv row so support/gas-topup/downstream lookups can find the wallet.
// Runs GLOBALLY (not just in Onboarding step 7) so pre-Privy users who
// authenticate via the wallet FAB, BuyTokensModal, or any Privy entry point
// still get their identity persisted server-side. Guarded by sessionStorage so
// re-renders and route changes don't re-POST.
// Fires once per browser session when PNPtv is logged in but Privy is not.
// Triggers Privy's login modal automatically so users never have to hunt for
// "reconnect wallet" when switching devices — Privy's MPC layer recovers the
// wallet shard on the new device as soon as they authenticate.
function PrivyAutoLogin() {
  const { ready, authenticated, login } = usePrivy();
  const { isAuthenticated, user } = useAuth();
  // Fase 1 of "wallets on-demand": only auto-login users who ALREADY have a
  // Privy identity linked in our DB. Users without one skip the modal
  // entirely — they'll see it only when they hit an explicit wallet flow
  // (Pay with wallet, Create wallet, etc.). Stops us from creating Privy
  // identities for users who never touch crypto (was inflating the orphan
  // count into the thousands). `null` = still checking; `true` = auto-login
  // allowed; `false` = skip.
  const [hasPrivyId, setHasPrivyId] = useState<boolean | null>(null);
  useEffect(() => {
    if (!isAuthenticated) { setHasPrivyId(null); return; }
    let cancelled = false;
    getLinkedWallet()
      .then((r) => { if (!cancelled) setHasPrivyId(!!r.hasPrivyId); })
      .catch(() => { if (!cancelled) setHasPrivyId(false); });
    return () => { cancelled = true; };
  }, [isAuthenticated]);
  useEffect(() => {
    if (!isAuthenticated) return;   // PNPtv not logged in yet
    if (!ready) return;             // Privy SDK still initializing
    if (authenticated) return;      // Already connected — nothing to do
    if (hasPrivyId !== true) return; // Gate on existing Privy identity (Fase 1)
    const flag = "__pnptv_privy_autologin";
    // If a 409 was detected this session (Privy identity belongs to a different
    // PNPtv account), don't auto-trigger Privy login — user would just loop back
    // to the same 409. They can still open the wallet sheet manually.
    const staleFlag = "__pnptv_privy_stale_409";
    // Use localStorage (not sessionStorage) so the flag survives OIDC/OAuth
    // redirects that clear sessionStorage — prevents the popup-then-logout loop
    // where clearing sessionStorage during redirect resets the flag and fires again.
    try { if (sessionStorage.getItem(staleFlag) === "1") return; } catch { /* ignore */ }
    try { if (localStorage.getItem(flag) === "1") return; } catch { /* ignore */ }
    // Set the flag INSIDE the timeout so that a reload during the 1.8 s delay
    // doesn't permanently mark the session as "already triggered" before login()
    // ever fires. The OIDC-redirect concern is handled by the staleFlag above.
    const method = user?.lastLoginMethod;
    const t = setTimeout(() => {
      try { localStorage.setItem(flag, "1"); } catch { /* ignore */ }
      if (method === "x") login({ loginMethods: ["twitter"] });
      else if (method === "oidc") login({ loginMethods: ["email", "google"] });
      else login();
    }, 1800);
    return () => clearTimeout(t);
  }, [isAuthenticated, ready, authenticated, login, user?.lastLoginMethod, hasPrivyId]);
  // Clear the auto-login flag once the user successfully authenticates so that
  // future sessions where Privy becomes disconnected again will re-prompt them.
  // Without this, a single modal-dismiss permanently suppresses auto-login.
  useEffect(() => {
    if (!authenticated) return;
    try { localStorage.removeItem("__pnptv_privy_autologin"); } catch { /* ignore */ }
  }, [authenticated]);
  return null;
}

function PrivyIdentitySync() {
  const { authenticated, getAccessToken, logout: privyLogout } = usePrivy();
  const { wallets } = useWallets();
  const { isAuthenticated: isPnptvAuthenticated } = useAuth();
  // In-memory fallback for private-mode where sessionStorage throws — prevents
  // linkPrivyIdentity firing on every re-render when storage is unavailable.
  const linkedRef = useRef<Set<string>>(new Set());

  const { isLoading: isPnptvLoading } = useAuth();

  // When the PNPtv user logs out, also clear Privy's localStorage session so
  // the next user to log in on this browser doesn't inherit the previous
  // user's embedded wallet (Privy persists per-origin, not per-cookie).
  // Guard with isLoading: on cold page load useAuth starts false before
  // checkAuthStatus resolves — without the guard we'd spuriously log out
  // Privy during initialization if Privy restores faster than the backend.
  useEffect(() => {
    if (isPnptvLoading) return;
    if (!isPnptvAuthenticated && authenticated) {
      // Also clear the stale-409 flag so the next user gets a fresh auto-login.
      try { sessionStorage.removeItem("__pnptv_privy_stale_409"); } catch { /* ignore */ }
      try { localStorage.removeItem("__pnptv_privy_autologin"); } catch { /* ignore */ }
      privyLogout().catch(() => {});
    }
  }, [isPnptvAuthenticated, isPnptvLoading, authenticated, privyLogout]);

  useEffect(() => {
    if (!authenticated || wallets.length === 0) return;
    const walletKey = wallets.map((w) => w.address).sort().join(",");
    const flag = `__pnptv_privy_linked:${walletKey}`;
    // Guard synchronously before any async work so concurrent re-renders
    // don't all proceed past the check before the first call completes.
    if (linkedRef.current.has(walletKey)) return;
    linkedRef.current.add(walletKey);
    try { if (sessionStorage.getItem(flag) === "1") return; } catch { /* ignore */ }
    let cancelled = false;
    (async () => {
      try {
        const token = await getAccessToken();
        if (!token || cancelled) return;
        await linkPrivyIdentity(token);
        try { sessionStorage.setItem(flag, "1"); } catch { /* ignore */ }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Privy session belongs to a different PNPtv account (e.g. shared
        // browser). Clear it so this user gets a fresh Privy login prompt.
        if (msg === "privy_id_already_linked") {
          // Set a flag so PrivyAutoLogin doesn't re-trigger after the logout
          // (would create an infinite loop: same X/email → same Privy ID → 409).
          // Also set a user-visible conflict flag so the needs_login panel can
          // show an explanatory message instead of a blank login prompt.
          try {
            sessionStorage.setItem("__pnptv_privy_stale_409", "1");
            sessionStorage.setItem("__pnptv_privy_conflict_msg", "1");
          } catch { /* ignore */ }
          privyLogout().catch(() => {});
          return;
        }
        Sentry.addBreadcrumb({
          category: "privy",
          level: "warning",
          message: "linkPrivyIdentity failed",
          data: { error: msg },
        });
      }
    })();
    return () => { cancelled = true; };
  }, [authenticated, wallets.map((w) => w.address).sort().join(","), getAccessToken, privyLogout]);

  // Cross-device seed for preferred wallet: if this browser has no localStorage
  // preference but the server row has one (set from another device), seed it
  // so this device also honors the choice. Runs once per auth cycle. Uses a
  // sessionStorage flag to avoid re-fetching on every route change.
  useEffect(() => {
    if (!authenticated) return;
    const seedFlag = "__pnptv_pref_wallet_seeded";
    try { if (sessionStorage.getItem(seedFlag) === "1") return; } catch { /* ignore */ }
    let cancelled = false;
    (async () => {
      try {
        // Read local first — if the user has already picked on this device,
        // don't overwrite with the server value (local wins for this session).
        const localPref = (() => {
          try { return localStorage.getItem(PREFERRED_WALLET_KEY); } catch { return null; }
        })();
        if (localPref) {
          try { sessionStorage.setItem(seedFlag, "1"); } catch { /* ignore */ }
          return;
        }
        const linked = await getLinkedWallet();
        if (cancelled) return;
        if (linked?.preferredWalletAddress) {
          try { localStorage.setItem(PREFERRED_WALLET_KEY, linked.preferredWalletAddress); } catch { /* ignore */ }
        }
        try { sessionStorage.setItem(seedFlag, "1"); } catch { /* ignore */ }
      } catch {
        // Non-fatal — device just falls back to the P1/P2 default (embedded
        // then first external) if the server call errors.
      }
    })();
    return () => { cancelled = true; };
  }, [authenticated]);
  return null;
}

function useFoundersPopup() {
  const { user, isAuthenticated } = useAuth();
  const [secsLeft, setSecsLeft] = useState(0);
  const [localDismissed, setLocalDismissed] = useState(false);

  useEffect(() => {
    const exp = user?.foundersOfferExpiresAt;
    if (!exp) return;
    const update = () => setSecsLeft(Math.max(0, Math.floor((new Date(exp).getTime() - Date.now()) / 1000)));
    update();
    const id = setInterval(update, 1000);
    return () => clearInterval(id);
  }, [user?.foundersOfferExpiresAt]);

  const exp = user?.foundersOfferExpiresAt;
  // Window start = offer expiry - 1 hour. Dismissal is only valid within the current window.
  const windowStart = exp ? new Date(new Date(exp).getTime() - 3600 * 1000) : null;
  const dbDismissed = !!(
    user?.foundersPopupDismissedAt &&
    windowStart &&
    new Date(user.foundersPopupDismissedAt) >= windowStart
  );
  const dismissed = localDismissed || dbDismissed;
  const visible = isAuthenticated && !dismissed && secsLeft > 0;
  // Widget shows after the full-screen upsell is dismissed but while timer is still live
  const widgetVisible = isAuthenticated && dismissed && secsLeft > 0;

  const dismiss = () => {
    setLocalDismissed(true);
    dismissFoundersPopup().catch(() => {});
  };

  const h = Math.floor(secsLeft / 3600);
  const m = Math.floor((secsLeft % 3600) / 60);
  const s = secsLeft % 60;
  const countdown = `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
  return { visible, widgetVisible, dismiss, countdown, secsLeft };
}

function useYear50Popup() {
  const { user, isAuthenticated } = useAuth();
  const [localDismissed, setLocalDismissed] = useState(false);

  const exp = user?.foundersOfferExpiresAt;
  // Show 48h after the founders window was set (founders expires at reset+1h, so +47h = reset+48h)
  const year50Unlocked = !!(exp && (new Date(exp).getTime() + 47 * 3600 * 1000) < Date.now());
  const stillOnTrial = user?.subscriptionType === "trial" || user?.subscriptionType === "prime-trial-3d";

  // Window start = same as founders: offer expiry - 1 hour. Stale dismissals (pre-window) don't count.
  const windowStart = exp ? new Date(new Date(exp).getTime() - 3600 * 1000) : null;
  const dbDismissed = !!(
    user?.year50PopupDismissedAt &&
    windowStart &&
    new Date(user.year50PopupDismissedAt) >= windowStart
  );
  const dismissed = localDismissed || dbDismissed;
  const visible = isAuthenticated && !dismissed && year50Unlocked && stillOnTrial;

  const dismiss = () => {
    setLocalDismissed(true);
    dismissYear50Popup().catch(() => {});
  };

  return { visible, dismiss };
}

const PRIME_UPSELL_DISMISSED_KEY = "pnptv:prime-upsell-dismissed-at";
const PRIME_UPSELL_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
const PRIME_UPSELL_HIDE_PATHS = ["/subscribe", "/checkout", "/lifetime100", "/confirm-payment"];

function AppOverlays() {
  const { isAuthenticated, refreshUser } = useAuth();
  const { isFree } = useTier();
  const [pathname, setPathname] = useState(() => router.state.location.pathname);
  useEffect(() => router.subscribe((s) => setPathname(s.location.pathname)), []);
  const { suspendedMsg, incomingCall, dismissIncomingCall } = useGlobalSocketEvents();
  const { primeGranted, dismissPrime } = useReferralCapture();
  const founders = useFoundersPopup();
  const year50 = useYear50Popup();
  const [widgetExpanded, setWidgetExpanded] = useState(false);
  const [widgetSessionDismissed, setWidgetSessionDismissed] = useState(false);

  const [upsellDismissed, setUpsellDismissed] = useState(() => {
    try {
      const ts = localStorage.getItem(PRIME_UPSELL_DISMISSED_KEY);
      return ts ? Date.now() - Number(ts) < PRIME_UPSELL_TTL_MS : false;
    } catch { return false; }
  });

  const dismissUpsell = () => {
    try { localStorage.setItem(PRIME_UPSELL_DISMISSED_KEY, String(Date.now())); } catch { /* */ }
    setUpsellDismissed(true);
  };

  const upsellHiddenPath = PRIME_UPSELL_HIDE_PATHS.some(p => pathname.startsWith(p));
  const showUpsell = isAuthenticated && isFree && !upsellDismissed && !upsellHiddenPath;
  // Silent push recovery: if the user already granted permission but has no
  // active subscription (e.g. VAPID rotation wiped it), re-subscribe without
  // any user interaction — they already said yes.
  useEffect(() => {
    if (!isAuthenticated) return;
    if (!("PushManager" in window) || !("serviceWorker" in navigator)) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const KEY = "pnptv:push:silent-resub-tried";
    if (sessionStorage.getItem(KEY)) return; // only once per tab
    sessionStorage.setItem(KEY, "1");
    navigator.serviceWorker.ready.then((reg) =>
      reg.pushManager.getSubscription().then((sub) => {
        if (!sub) subscribeToPush().catch(() => {});
      })
    ).catch(() => {});
  }, [isAuthenticated]);

  useDocumentDir();
  useScreenCaptureGuard();
  usePartnerGroupAttribution();
  return (
    <>
      <PermissionOnboarding isAuthenticated={isAuthenticated} />
      <UnlinkTelegramNudge />
      <FlashOfferBanner />
      <InstallPill />
      <TelegramOpenInBrowserBanner />
      <PushNotificationPill />
      <IosPwaInstallBanner />
      <PushInterstitial isAuthenticated={isAuthenticated} />
      <UpdateAvailableModal />
      <FloatingCallOverlay />
      <MiniPlayer />
      {showUpsell && (
        <div className="fixed top-0 left-0 right-0 z-[250] flex items-center justify-between gap-2 px-4 py-2" style={{ background: "linear-gradient(90deg, #9B00B0, #D4007A)" }}>
          <p className="flex-1 text-xs font-semibold text-white text-center leading-snug truncate">
            ✨ Live rooms · Exclusive videos · Private calls — all in PRIME.
          </p>
          <a
            href="/subscribe?ref=free-upsell-strip"
            className="flex-shrink-0 bg-white/20 hover:bg-white/30 active:bg-white/10 text-white text-xs font-black px-3 py-1 rounded-full transition-colors whitespace-nowrap"
          >
            Get PRIME →
          </a>
          <button
            type="button"
            onClick={dismissUpsell}
            className="flex-shrink-0 text-white/60 hover:text-white transition-colors"
            aria-label="Dismiss"
          >
            <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>
      )}
      {primeGranted && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[9997] w-[calc(100%-2rem)] max-w-sm animate-slide-in-top">
          <div
            className="flex items-center gap-3 px-4 py-3.5 rounded-2xl shadow-2xl"
            style={{ background: "linear-gradient(135deg, #D4007A, #9B00B0)", border: "1px solid rgba(255,255,255,0.2)" }}
          >
            <span className="text-xl flex-shrink-0" aria-hidden="true">🎉</span>
            <p className="flex-1 text-sm font-semibold text-white leading-snug">
              You got 24 hours of PRIME — enjoy!
            </p>
            <button
              onClick={dismissPrime}
              className="flex-shrink-0 text-white/70 hover:text-white transition-colors"
              aria-label="Dismiss"
            >
              <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
              </svg>
            </button>
          </div>
        </div>
      )}
      {suspendedMsg && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/80 p-6">
          <div className="bg-[#1C1C1E] border border-red-500/40 rounded-2xl p-6 max-w-sm w-full text-center space-y-3">
            <p className="text-2xl">⛔</p>
            <p className="text-red-400 font-semibold">Account Suspended</p>
            <p className="text-pnp-textSecondary text-sm">{suspendedMsg}</p>
            <p className="text-pnp-textSecondary text-xs">Redirecting to login…</p>
          </div>
        </div>
      )}
      {incomingCall && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[9998] w-[calc(100%-2rem)] max-w-sm">
          <div className="bg-[#0d1f0d] border border-green-500/30 rounded-2xl shadow-2xl px-4 py-3 flex items-center gap-3">
            <span className="w-2.5 h-2.5 rounded-full bg-green-400 animate-pulse flex-shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-white truncate">
                Incoming video call
              </p>
              <p className="text-xs text-green-300/80 truncate">{incomingCall.callerName}</p>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
              <button
                type="button"
                onClick={() => {
                  const call = incomingCall;
                  dismissIncomingCall();
                  connectSocket().emit("dm:call:accept", { callId: call.callId });
                  const url = `/dm/${call.callerId}?call=${encodeURIComponent(call.roomName)}&caller=${call.callerId}&callee=${call.calleeId}&callId=${call.callId}`;
                  router.navigate(url);
                }}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold text-white bg-green-600 hover:bg-green-500 transition-all active:scale-95"
              >
                Answer
              </button>
              <button
                type="button"
                onClick={() => {
                  const call = incomingCall;
                  dismissIncomingCall();
                  connectSocket().emit("dm:call:decline", { callId: call.callId, roomName: call.roomName });
                }}
                className="px-3 py-1.5 rounded-xl text-xs font-semibold text-white/80 border border-white/10 hover:bg-red-500/20 hover:border-red-500/40 hover:text-red-400 transition-all active:scale-95"
              >
                Decline
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Founders floating widget — shown after onboarding upsell is skipped, while 1h window is still live */}
      {founders.widgetVisible && !widgetSessionDismissed && (
        <div className="fixed bottom-4 right-4 z-[9996] flex flex-col items-end gap-2">
          {widgetExpanded && (
            <div
              className="rounded-2xl shadow-2xl w-[19rem] overflow-hidden"
              style={{
                background: "linear-gradient(160deg, #080008, #14001e)",
                border: "1px solid rgba(212,0,122,0.35)",
              }}
            >
              <div className="p-4">
                <div className="flex items-start justify-between mb-3">
                  <div>
                    <p className="text-sm font-black text-white">PNPtv! Founders</p>
                    <p className="text-xs text-pnp-textSecondary mt-0.5">
                      $99.99 · Lifetime access
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setWidgetExpanded(false)}
                    className="flex-shrink-0 ml-2 text-white/40 hover:text-white/80 transition-colors"
                    aria-label="Collapse"
                  >
                    <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                      <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
                    </svg>
                  </button>
                </div>
                <WalletPayCard
                  surface="prime"
                  amountUsd={99.99}
                  entitlementSpec={{ planId: "lifetime-pass" }}
                  label="💳 Pay $99.99 · Founders"
                  onSuccess={() => {
                    setWidgetExpanded(false);
                    refreshUser().catch(() => {});
                  }}
                  compact
                />
              </div>
            </div>
          )}
          {/* Pill trigger */}
          <div
            className="flex items-center gap-2 rounded-2xl px-3 py-2 shadow-2xl cursor-pointer select-none"
            style={{
              background: "linear-gradient(135deg, #0d0015, #1a0022)",
              border: "1px solid rgba(212,0,122,0.45)",
            }}
            onClick={() => setWidgetExpanded((e) => !e)}
            role="button"
            aria-label="Founders offer"
          >
            <span className="w-2 h-2 rounded-full flex-shrink-0 animate-pulse" style={{ background: "#D4007A" }} aria-hidden="true" />
            <span className="text-xs font-black text-white">Founders</span>
            <span
              className="text-xs font-mono"
              style={{ color: "rgba(255,183,0,0.85)" }}
            >
              {founders.countdown}
            </span>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setWidgetSessionDismissed(true); }}
              className="ml-0.5 text-white/30 hover:text-white/70 transition-colors focus-visible:outline-none"
              aria-label="Dismiss founders offer"
            >
              <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
              </svg>
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export default function App() {
  useNavigationDiagnostics();

  // /checkout has its own PrivyProvider (different app ID + spending policy)
  // and must NOT be nested inside the main app's PrivyProvider — Privy throws
  // on nested instances. Render it standalone before any other providers mount.
  // Use window.location.pathname (not a hook) because we're outside the Router.
  // In-app navigation to /checkout must use a full-page nav (window.location.href)
  // so this check fires correctly on each load.
  if (window.location.pathname === "/checkout" || window.location.pathname === "/subscribe") {
    return (
      <ErrorBoundary>
        <HelmetProvider>
          <Suspense fallback={null}>
            <LazyCheckout />
          </Suspense>
        </HelmetProvider>
      </ErrorBoundary>
    );
  }

  if (window.location.pathname === "/donate") {
    return (
      <ErrorBoundary>
        <HelmetProvider>
          <Suspense fallback={null}>
            <LazyDonate />
          </Suspense>
        </HelmetProvider>
      </ErrorBoundary>
    );
  }

  // Fire a single geo-country probe at bootstrap so payment flows can read
  // sessionStorage['pnptv_geo_latam'] synchronously when deciding onramp
  // provider (shouldPreferMoonPay → routes LATAM users through MoonPay
  // instead of Stripe Link). Fail-silent.
  useEffect(() => {
    if (sessionStorage.getItem("pnptv_geo_latam") !== null) return;
    fetch("/api/webapp/geo")
      .then((r) => r.json())
      .then((d) => {
        try {
          sessionStorage.setItem("pnptv_geo_latam", d?.isLatam ? "1" : "0");
          if (d?.suggestedLang && d.suggestedLang !== "en") {
            sessionStorage.setItem("pnptv_geo_lang", d.suggestedLang);
          }
        } catch { /* private browsing */ }
      })
      .catch(() => { /* fail open */ });
  }, []);

  return (
    <ErrorBoundary>
      <HelmetProvider>
        <AuthProvider>
          <PresenceProvider>
            <NotificationProvider>
              <MusicPlayerProvider>
                {/*
                  MainStageProvider must sit INSIDE AuthProvider (needs
                  isAuthenticated) and OUTSIDE RouterProvider (must survive
                  route changes). It creates the single LiveKit Room instance
                  and owns the connection lifecycle for persistent cam-across-
                  navigation (Phase 2 of cam-first redesign).
                */}
                <MainStageProvider>
                  <FloatingCallProvider>
                  <MiniPlayerProvider>
                  <PrivyProvider
                    appId={import.meta.env.VITE_PRIVY_APP_ID as string}
                    config={{
                      defaultChain: base,
                      // Mainnet is included so users can bridge stranded ETH/USDC
                      // out of Ethereum → Base without needing to export the key
                      // or install MetaMask. The wallet UI still defaults to Base.
                      supportedChains: [base, mainnet],
                      // Privy-only auth. External wallet imports (MetaMask, Coinbase,
                      // WalletConnect / Trust / Rabby, etc.) are intentionally NOT
                      // offered — every wallet lives inside Privy so we can enforce
                      // single-wallet-per-user, gas top-ups, and never-log-out flows
                      // without depending on an external signer the user might lose.
                      loginMethodsAndOrder: {
                        primary: ["email", "google", "twitter"],
                      },
                      // "off" prevents auto-creating a Privy embedded wallet at login for
                      // every user — free tier has a wallet-slot cap and most users never
                      // pay with crypto. Wallets are created on-demand: creators get one
                      // via provisionCreatorWallet(); other users get one the moment they
                      // initiate a crypto payment (Privy SDK creates it inline).
                      embeddedWallets: { ethereum: { createOnLogin: "off" } },
                      // fundingMethods is dashboard-controlled in this SDK version;
                      // VITE_STRIPE_ONRAMP_ENABLED / VITE_MOONPAY_ONRAMP_ENABLED are
                      // read by PayInWalletChips to filter the useFundWallet call instead.
                      // Own WalletConnect Cloud project id — dedicated rate-limit +
                      // reliable Trust/Rainbow/etc handshake. Falls back to Privy's
                      // shared id if unset (works but with silent throttling).
                      walletConnectCloudProjectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID as string | undefined,
                      appearance: {
                        theme: "dark",
                        accentColor: "#D4007A",
                        walletList: [
                          "detected_wallets",
                          "wallet_connect",
                          "metamask",
                          "coinbase_wallet",
                          "rainbow",
                          "phantom",
                          "zerion",
                          "okx_wallet",
                          "bybit_wallet",
                          "rabby_wallet",
                          "cryptocom",
                          "uniswap",
                          "binance",
                          "bitget_wallet",
                          "kraken_wallet",
                          "robinhood_wallet",
                          "safe",
                          "base_account",
                          "ronin_wallet",
                          "haha_wallet",
                          "solflare",
                          "backpack",
                          "jupiter",
                          "binanceus",
                          "detected_solana_wallets",
                          "detected_ethereum_wallets",
                          "wallet_connect_qr",
                          "wallet_connect_qr_solana",
                          "universal_profile",
                        ],
                      },
                    }}
                  >
                    <PrivyReadinessBreadcrumb />
                    <PrivyIdentitySync />
                    <PrivyAutoLogin />
                    <BuyRushProvider>
                      <CategoryLauncherProvider>
                        <RouterProvider router={router} />
                        <AppOverlays />
                      </CategoryLauncherProvider>
                    </BuyRushProvider>
                  </PrivyProvider>
                  </MiniPlayerProvider>
                  </FloatingCallProvider>
                </MainStageProvider>
              </MusicPlayerProvider>
            </NotificationProvider>
          </PresenceProvider>
        </AuthProvider>
      </HelmetProvider>
    </ErrorBoundary>
  );
}
