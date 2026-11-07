// Browser-context detection for payment flows (see PayInWalletChips'
// onramp notes): where window.open popups can't work.

// Embedded webviews where window.open is unsupported.
export function isInAppBrowser(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if ((window as { Telegram?: { WebApp?: { initData?: string } } }).Telegram?.WebApp?.initData) return true;
  } catch { /* ignore */ }
  const ua = navigator.userAgent || "";
  return /FBAN|FBAV|Instagram|TikTok|musical_ly|Line\/|Snapchat|Twitter|; wv\)/i.test(ua);
}

// True when running inside the Telegram WebApp container (any OS).
// Detected via the Telegram.WebApp.initData sentinel injected by the TG client.
export function isTelegramWebApp(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return !!(window as { Telegram?: { WebApp?: { initData?: string } } }).Telegram?.WebApp?.initData;
  } catch {
    return false;
  }
}

// True when the user agent indicates an Android Instagram, TikTok, or Facebook
// in-app browser (applicable to both iOS and Android — the regex covers both,
// but callers that need OS discrimination combine this with /Android/i separately).
function isAndroidSocialWebview(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android/i.test(ua) && /FBAN|FBAV|Instagram|TikTok|musical_ly/i.test(ua);
}

export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && (navigator as { maxTouchPoints?: number }).maxTouchPoints! > 1);
}

export function isIOSStandalone(): boolean {
  if (typeof window === "undefined" || !isIOS()) return false;
  return window.matchMedia?.("(display-mode: standalone)").matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;
}

// Contexts where MoonPay's popup cannot open, so only Stripe works in place.
export function popupsUnsupported(): boolean {
  return isInAppBrowser() || isIOSStandalone();
}

// Contexts where Stripe's SMS verification iframe is likely blocked or broken:
// Android Telegram WebApp, iOS Telegram WebApp, iOS in-app browsers
// (Instagram/TikTok/Snapchat), Android social webviews (IG/TikTok/FB),
// and iOS standalone PWA. Returns true → show pre-emptive warning before addFunds.
export function smsVerifLikelyBlocked(): boolean {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent || "";
  // Android Telegram WebApp
  if (/Android/i.test(ua) && isTelegramWebApp()) return true;
  // iOS Telegram WebApp
  if (isIOS() && isTelegramWebApp()) return true;
  // iOS standalone PWA
  if (isIOSStandalone()) return true;
  // iOS social webviews (Instagram/TikTok/Snapchat)
  if (isIOS() && /Instagram|TikTok|musical_ly|Snapchat/i.test(ua)) return true;
  // Android social webviews (Instagram/TikTok/Facebook)
  if (isAndroidSocialWebview()) return true;
  return false;
}

// True for Safari on desktop and ALL iOS browsers (Chrome/Firefox on iOS still
// use WebKit under the hood). Kept for callers that use it directly.
export function isWebKitBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  if (isIOS()) return true; // every iOS browser is WebKit
  const ua = navigator.userAgent || "";
  return /Safari/i.test(ua) && !/Chrome|CriOS|FxiOS|EdgA|OPR/i.test(ua);
}

// Returns true ONLY when Stripe popup literally cannot open at all —
// TG webview and other in-app browsers that block window.open entirely.
// Stripe → Meld skip should only fire here; Safari/iOS gets Stripe first
// (they can show Stripe's modal fine in recent versions).
export function shouldSkipToMeld(): boolean {
  if (typeof window === "undefined") return false;
  return isInAppBrowser() || isTelegramWebApp();
}

/** @deprecated use shouldSkipToMeld() for pre-emptive skip; let callsite handle rate-limit fallback */
export function shouldUseMeld(): boolean {
  return shouldSkipToMeld();
}

/** @deprecated renamed to shouldUseMeld */
export const shouldUseSwapped = shouldUseMeld;
/** @deprecated renamed to shouldUseMeld */
export const shouldUseMoonPay = shouldUseMeld;

// Stripe Link rate-limit cache. When Privy's addFunds returns
// "rate_limited" (Stripe SMS OTP throttled on the user's phone), we persist
// a flag with 4h TTL so subsequent visits skip Stripe entirely and go
// straight to Meld. Previously each new session re-tried Stripe → got
// rate-limited again → auto-switched → user still waited through the whole
// SMS OTP timeout. Now we never hit Stripe again until the window clears.
const STRIPE_RL_KEY = "pnp:stripe_rate_limited_until";
const STRIPE_RL_MS = 4 * 60 * 60 * 1000; // 4h

export function markStripeRateLimited(): void {
  if (typeof localStorage === "undefined") return;
  try { localStorage.setItem(STRIPE_RL_KEY, String(Date.now() + STRIPE_RL_MS)); } catch { /* private */ }
}

export function isStripeRateLimited(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const raw = localStorage.getItem(STRIPE_RL_KEY);
    if (!raw) return false;
    const until = Number(raw);
    if (!Number.isFinite(until) || until <= Date.now()) {
      localStorage.removeItem(STRIPE_RL_KEY);
      return false;
    }
    return true;
  } catch { return false; }
}

// Meld failure cache. When Meld fails (non-cancel) we set a 30-min TTL so
// the cascade can skip Meld and go straight to MoonPay on the next attempt.
const MELD_FAILED_KEY = "pnp:meld_failed_until";
const MELD_FAILED_MS = 30 * 60 * 1000; // 30min

export function markMeldFailed(_reason?: string): void {
  if (typeof localStorage === "undefined") return;
  try { localStorage.setItem(MELD_FAILED_KEY, String(Date.now() + MELD_FAILED_MS)); } catch { /* private */ }
}

export function isMeldFailed(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const raw = localStorage.getItem(MELD_FAILED_KEY);
    if (!raw) return false;
    const until = Number(raw);
    if (!Number.isFinite(until) || until <= Date.now()) {
      localStorage.removeItem(MELD_FAILED_KEY);
      return false;
    }
    return true;
  } catch { return false; }
}

// Apple Pay available in this browser. Reads synchronously — if the user's
// iPhone has Apple Pay cards registered AND they're in Safari, MoonPay's
// Apple Pay flow is one tap (no SMS OTP), far better UX than Stripe Link.
export function hasApplePay(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const ApplePaySession = (window as unknown as { ApplePaySession?: { canMakePayments: () => boolean } }).ApplePaySession;
    return !!ApplePaySession && typeof ApplePaySession.canMakePayments === "function" && ApplePaySession.canMakePayments();
  } catch { return false; }
}

// Reads the LATAM flag the useLatam() hook writes to sessionStorage after
// hitting /api/webapp/geo. Used for local currency display — NOT for routing
// users away from Stripe (all users get Stripe first now).
export function isLatamUserCached(): boolean {
  if (typeof sessionStorage === "undefined") return false;
  try { return sessionStorage.getItem("pnptv_geo_latam") === "1"; } catch { return false; }
}

// Returns true only when BOTH Stripe AND Meld have already been tried and
// failed on this device. Used as the third-tier escalation condition.
// Callers should still check shouldSkipToMeld() first for the zero-tier bypass.
export function shouldPreferMoonPay(): boolean {
  if (typeof window === "undefined") return false;
  if (import.meta.env.VITE_MOONPAY_ONRAMP_ENABLED === "false") return false;
  return isStripeRateLimited() && isMeldFailed();
}

// Cross-browser clipboard write. Tries the async Clipboard API first (requires
// HTTPS + user gesture; may be absent in Telegram WebApp and some iOS WebViews),
// then falls back to the legacy textarea + execCommand path. Throws if both fail.
export async function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // execCommand fallback for WebViews where Clipboard API is unavailable
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(ta);
  if (!ok) throw new Error("copy failed");
}
