import React, { useState, useEffect, useCallback, useRef } from "react";
import { Helmet, HelmetProvider } from "react-helmet-async";
import {
  PrivyProvider,
  usePrivy,
  useLoginWithEmail,
  useLoginWithOAuth,
  useDepositFunds,
  useWallets,
} from "@privy-io/react-auth";
import { base } from "viem/chains";
import { Skeleton } from "@pnptv/ui-kit";
import type { SubscriptionPlan, TokenPackage } from "@/lib/api";
import { getTokenPackages, getProfile } from "@/lib/api";
import {
  CheckCircle,
  AlertTriangle,
  ArrowLeft,
  Mail,
  Lock,
  Shield,
  RefreshCw,
  Zap,
} from "lucide-react";
import { shouldSkipToMeld, markStripeRateLimited, isStripeRateLimited, markMeldFailed, isMeldFailed } from "@/lib/browserEnv";
import { grossUpForOnramp } from "@/components/payments/PayInWalletChips";
import { CryptoInfoModal } from "@/components/payments/CryptoInfoModal";

// ── Constants ─────────────────────────────────────────────────────────────────

// The receiver address comes ONLY from /api/checkout/config. There is no
// hard-coded fallback: a stale address would send real money to a wallet the
// reconciler does not watch, so Pay stays disabled until the config loads.

const VISIBLE_PLAN_IDS = new Set([
  "member_monthly",
  "prime-week-pass-7d",
  "monthly-pass",
  "prime-diamond-pass-365d",
  "prime-lifetime-249",
]);
const MEMBER_PLAN_IDS = new Set(["member_monthly"]);

const REMITLY_LINKS: Record<string, { url: string; label: string }> = {
  "prime-week-pass-7d":      { url: "https://remit.ly/28ph3107", label: "Send via Remitly — Week Pass" },
  "monthly-pass":            { url: "https://remit.ly/1e8wq0ja", label: "Send via Remitly — Monthly" },
  "prime-diamond-pass-365d": { url: "https://remit.ly/2gc69pbr", label: "Send via Remitly — Yearly" },
  "lifetime100":             { url: "https://remit.ly/32i1l4js", label: "Send via Remitly — Lifetime" },
  "lifetime50":              { url: "https://remit.ly/32i1l4js", label: "Send via Remitly — Lifetime" },
};

interface CallIntent {
  creatorId: string;
  packageId: string;
  packageLabel: string;
  priceUsd: number;
  creatorName: string;
  startAt?: string | null;
  endAt?: string | null;
  clientNotes?: string | null;
  creatorHandle?: string;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmt(amount: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount);
}

// Indicative local-currency equivalents for LATAM countries.
// Rates are approximate fallback values — live rate from geo API takes precedence.
const FX_RATES: Record<string, { currency: string; rate: number; locale: string }> = {
  CO: { currency: "COP", rate: 4200,  locale: "es-CO" },
  MX: { currency: "MXN", rate: 17.5,  locale: "es-MX" },
  BR: { currency: "BRL", rate: 5.2,   locale: "pt-BR" },
  AR: { currency: "ARS", rate: 950,   locale: "es-AR" },
  CL: { currency: "CLP", rate: 940,   locale: "es-CL" },
};

function fmtLocalCurrency(amountUsd: number, geoCountry?: string | null, geoRate?: number | null): string | null {
  try {
    const country = geoCountry || null;
    if (!country) return null;
    const fx = FX_RATES[country.toUpperCase()];
    if (!fx) return null;
    const rate = (geoRate && geoRate > 0) ? geoRate : fx.rate;
    const local = amountUsd * rate;
    const formatted = new Intl.NumberFormat(fx.locale, {
      style: "currency",
      currency: fx.currency,
      maximumFractionDigits: 0,
    }).format(local);
    return `~${formatted}`;
  } catch {
    return null;
  }
}


function durationLabel(days: number): string {
  if (days >= 36500) return "Lifetime";
  const years = Math.round(days / 365);
  if (days >= 365) return `${years} Year${years > 1 ? "s" : ""}`;
  const months = Math.round(days / 30);
  if (days >= 30) return `${months} Month${months > 1 ? "s" : ""}`;
  return `${days} Day${days > 1 ? "s" : ""}`;
}

function getPlanTier(plan: SubscriptionPlan): "PRIME" | "BASIC" {
  const t = (plan.tier || "").toLowerCase();
  return t === "member" || MEMBER_PLAN_IDS.has(plan.id) ? "BASIC" : "PRIME";
}

async function verifyCheckout(
  payload: { planId: string; privyUserId: string; email?: string; txHash?: string; embeddedWalletAddress?: string; onrampResult?: Record<string, unknown> },
  token?: string | null,
): Promise<{ ok: boolean; wasAlreadyActive?: boolean; pending?: boolean; message?: string }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  // Retry up to 3 times with backoff — network blips here used to drop
  // payments silently (orphan on-chain receipts with no DB record).
  const delays = [0, 1500, 4000];
  let lastErr: Error | null = null;
  for (const delay of delays) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const res = await fetch("/api/checkout/verify", {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // Don't retry on 4xx validation errors — only on 5xx / network.
        if (res.status >= 400 && res.status < 500) {
          throw new Error(body?.error || `Verification failed (${res.status})`);
        }
        lastErr = new Error(body?.error || `Verification failed (${res.status})`);
        continue;
      }
      return res.json();
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr || new Error("Verification failed after retries");
}

async function verifyTokenCheckout(
  payload: { packageId: string; privyUserId: string; email?: string; embeddedWalletAddress?: string; onrampResult?: Record<string, unknown> },
  token?: string | null,
): Promise<unknown> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch("/api/checkout/tokens/verify", {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body?.error || `Verification failed (${res.status})`);
  }
  return res.json();
}

async function verifyCallCheckout(
  payload: {
    packageId: string;
    creatorId: string;
    startAt?: string | null;
    endAt?: string | null;
    clientNotes?: string | null;
    privyUserId: string;
    email?: string;
    embeddedWalletAddress?: string;
    onrampResult?: Record<string, unknown>;
  },
  token?: string | null,
): Promise<unknown> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch("/api/checkout/calls/verify", {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body?.error || `Verification failed (${res.status})`);
  }
  return res.json();
}

async function verifyCreatorSubCheckout(
  payload: { creatorId: string; priceUsd: number; privyUserId: string; email?: string; embeddedWalletAddress?: string; onrampResult?: Record<string, unknown> },
  token?: string | null,
): Promise<unknown> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch("/api/checkout/creator-sub/verify", {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body?.error || `Verification failed (${res.status})`);
  }
  return res.json();
}

// ── Step indicator ────────────────────────────────────────────────────────────

type CheckoutStep = "plan" | "account" | "pay" | "success";
type CheckoutType = "" | "tokens" | "call" | "creator_sub";

function getSteps(type: CheckoutType): { key: CheckoutStep; label: string }[] {
  if (type === "tokens") {
    return [
      { key: "plan", label: "Tokens" },
      { key: "account", label: "Account" },
      { key: "pay", label: "Payment" },
      { key: "success", label: "Done" },
    ];
  }
  if (type === "call" || type === "creator_sub") {
    return [
      { key: "account", label: "Account" },
      { key: "pay", label: "Payment" },
      { key: "success", label: "Done" },
    ];
  }
  return [
    { key: "plan", label: "Plan" },
    { key: "account", label: "Account" },
    { key: "pay", label: "Payment" },
    { key: "success", label: "Done" },
  ];
}

function getStepIndex(type: CheckoutType, step: CheckoutStep): number {
  const steps = getSteps(type);
  return steps.findIndex((s) => s.key === step);
}

function StepIndicator({ current, type }: { current: CheckoutStep; type: CheckoutType }) {
  const steps = getSteps(type);
  const currentIdx = getStepIndex(type, current);

  return (
    <div className="flex items-center justify-center gap-0 mb-8" role="list" aria-label="Checkout steps">
      {steps.map((step, idx) => {
        const isDone = idx < currentIdx;
        const isActive = idx === currentIdx;
        const isLast = idx === steps.length - 1;
        return (
          <React.Fragment key={step.key + String(idx)}>
            <div className="flex flex-col items-center gap-1.5" role="listitem">
              <div
                className={[
                  "w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold transition-all duration-300",
                  isDone
                    ? "bg-pnp-accent text-white"
                    : isActive
                    ? "bg-pnp-accent/20 border-2 border-pnp-accent text-pnp-accent"
                    : "bg-pnp-surface border border-white/10 text-pnp-textSecondary",
                ].join(" ")}
                aria-current={isActive ? "step" : undefined}
              >
                {isDone ? (
                  <CheckCircle className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <span aria-hidden="true">{idx + 1}</span>
                )}
              </div>
              <span
                className={[
                  "text-[10px] font-medium transition-colors duration-300 hidden sm:block",
                  isActive ? "text-pnp-textPrimary" : "text-pnp-textSecondary",
                ].join(" ")}
              >
                {step.label}
              </span>
            </div>
            {!isLast && (
              <div
                className={[
                  "h-px flex-1 mx-2 mb-5 transition-all duration-300",
                  isDone ? "bg-pnp-accent/60" : "bg-white/10",
                ].join(" ")}
                aria-hidden="true"
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

// ── Step 1: Plan ──────────────────────────────────────────────────────────────

interface PlanStepProps {
  initialPlanId: string | null;
  onSelect: (plan: SubscriptionPlan) => void;
}

function PlanStep({ initialPlanId, onSelect }: PlanStepProps) {
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [recommendedId, setRecommendedId] = useState<string>("prime-diamond-pass-365d");

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    const configUrl = initialPlanId
      ? `/api/checkout/config?planId=${encodeURIComponent(initialPlanId)}`
      : "/api/checkout/config";
    fetch(configUrl)
      .then((r) => r.json())
      .then((data) => {
        if (!data.ok || !data.plans?.length) throw new Error("No plans available");
        const visible = (data.plans as SubscriptionPlan[]).filter((p) => VISIBLE_PLAN_IDS.has(p.id) || p.id === initialPlanId);
        if (data.recommendedPlanId) setRecommendedId(data.recommendedPlanId as string);
        setPlans(visible);
        const preselect = initialPlanId
          ? visible.find((p) => p.id === initialPlanId)?.id
          : visible.find((p) => p.id === (data.recommendedPlanId || "prime-diamond-pass-365d"))?.id ||
            visible[0]?.id;
        setSelectedId(preselect || visible[0]?.id || null);
      })
      .catch((err: Error) => setError(err.message || "Failed to load plans"))
      .finally(() => setLoading(false));
  }, [initialPlanId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!initialPlanId || loading || plans.length === 0) return;
    const plan = plans.find((p) => p.id === selectedId);
    if (plan) onSelect(plan);
  }, [plans.length, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) {
    return (
      <div className="space-y-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-24 w-full rounded-xl" />
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center gap-4 py-8 text-center">
        <div
          className="w-12 h-12 rounded-full flex items-center justify-center"
          style={{ background: "rgba(255,69,58,0.15)" }}
        >
          <AlertTriangle className="w-5 h-5 text-pnp-error" aria-hidden="true" />
        </div>
        <p className="text-sm text-pnp-textSecondary">{error}</p>
        <button
          type="button"
          onClick={load}
          className="flex items-center gap-2 min-h-[44px] px-5 rounded-xl text-sm font-semibold text-white transition-all active:scale-[0.98] focus-visible:outline-none"
          style={{ background: "#D4007A" }}
        >
          <RefreshCw className="w-4 h-4" aria-hidden="true" />
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3">

      {/* Hero */}
      <div
        style={{ background: "linear-gradient(135deg, #0B1436 0%, #1a0826 35%, #D4007A 75%, #E69138 100%)" }}
        className="rounded-2xl px-5 py-6 text-white relative overflow-hidden"
      >
        <p className="text-[11px] font-bold uppercase tracking-widest mb-1.5" style={{ color: "#E69138" }}>
          📺 PNP Latino TV by Santino &amp; Lex
        </p>
        <h1 className="font-['Ethnocentric_Rg',_'Roboto_Mono',_monospace] font-normal text-[21px] uppercase tracking-wide mb-2 leading-tight">
          Join PNPtv!
        </h1>
        <p className="text-[13px] leading-[19px]" style={{ color: "rgba(255,255,255,0.80)" }}>
          Full platform access · Ru$h tokens · exclusive channel by Santino and Lex
        </p>
      </div>

      {plans.map((plan) => {
        const tier = getPlanTier(plan);
        const isPrime = tier === "PRIME";
        const isSelected = plan.id === selectedId;
        const isRecommended = plan.id === recommendedId;
        const days = plan.duration_days || plan.duration || 30;
        const features = plan.features || [];
        const monthlyEquiv = null;

        return (
          <div
            key={plan.id}
            role="button"
            tabIndex={0}
            aria-pressed={isSelected}
            onClick={() => setSelectedId(plan.id)}
            onKeyDown={(e) => e.key === "Enter" && setSelectedId(plan.id)}
            className={[
              "rounded-2xl border-2 overflow-hidden transition-all duration-200 cursor-pointer active:scale-[0.99]",
              isSelected
                ? isPrime
                  ? "border-amber-400"
                  : "border-pnp-accent"
                : "border-pnp-border hover:border-pnp-controlBorder",
            ].join(" ")}
            style={{
              background: isPrime
                ? isSelected
                  ? "linear-gradient(160deg, rgba(217,119,6,0.12) 0%, #141007 100%)"
                  : "linear-gradient(160deg, rgba(217,119,6,0.05) 0%, #141007 100%)"
                : isSelected
                  ? "linear-gradient(160deg, rgba(212,0,122,0.10) 0%, #0e0e18 100%)"
                  : "var(--pnp-surface, #1e1e1e)",
              WebkitTapHighlightColor: "transparent",
            }}
          >
            {/* PRIME: PNP Latino TV channel banner */}
            {isPrime && (
              <div
                className="px-4 py-2 flex items-center gap-2"
                style={{
                  background: "linear-gradient(90deg, rgba(230,145,56,0.22), rgba(230,145,56,0.08))",
                  borderBottom: "1px solid rgba(230,145,56,0.25)",
                }}
              >
                <span className="text-[15px] leading-none" aria-hidden="true">📺</span>
                <span className="text-[11px] font-bold" style={{ color: "#E69138" }}>
                  Includes PNP Latino TV by Santino &amp; Lex
                </span>
              </div>
            )}

            <div className="px-4 pt-3 pb-4">
              {/* Plan header */}
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-white text-[17px] leading-tight">
                      {plan.display_name || plan.name}
                    </span>
                    {isRecommended && (
                      <span className="text-[9px] font-bold uppercase tracking-wider bg-amber-400 text-black px-2 py-0.5 rounded-full flex-shrink-0">
                        Best value
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] mt-0.5" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
                    {durationLabel(days)} access
                  </p>
                </div>

                <div className="text-right flex-shrink-0">
                  <div
                    className="text-2xl font-black leading-none"
                    style={{ color: isPrime ? "#E69138" : "#ffffff" }}
                  >
                    {fmt(plan.price)}
                  </div>
                  <p className="text-[10px] mt-0.5" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
                    {durationLabel(days)}
                  </p>
                </div>
              </div>

              {/* Features — always visible */}
              {features.length > 0 && (
                <ul className="mt-3 space-y-1.5" role="list">
                  {features.map((f, i) => (
                    <li
                      key={i}
                      className="flex items-start gap-2 text-[12px]"
                      style={{ color: "rgba(255,255,255,0.78)" }}
                    >
                      <span
                        className="flex-shrink-0 mt-px font-bold"
                        style={{ color: isPrime ? "#E69138" : "#D4007A" }}
                        aria-hidden="true"
                      >
                        ✓
                      </span>
                      {f}
                    </li>
                  ))}
                </ul>
              )}

              {/* CTA */}
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onSelect(plan); }}
                className="w-full min-h-[46px] mt-4 rounded-xl font-bold text-[14px] text-white transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1"
                style={{
                  background: isPrime
                    ? "linear-gradient(135deg, #E69138 0%, #b8711f 100%)"
                    : "linear-gradient(135deg, #D4007A 0%, #a0005e 100%)",
                }}
              >
                {isPrime
                  ? `Get PRIME — ${fmt(plan.price)}`
                  : `Get Basic — ${fmt(plan.price)}`}
              </button>
            </div>
          </div>
        );
      })}

      <p className="text-[10px] text-center pb-1" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
        No auto-renewal · Cancel anytime
      </p>
    </div>
  );
}

// ── Step 1 (tokens): Token Package ────────────────────────────────────────────

interface TokenPackageStepProps {
  packages: TokenPackage[];
  loading: boolean;
  initialPkgId: string | null;
  onSelect: (pkg: TokenPackage) => void;
}

function TokenPackageStep({ packages, loading, initialPkgId, onSelect }: TokenPackageStepProps) {
  const firstId = packages[0]?.id ?? "";
  const [selectedId, setSelectedId] = useState<string>(
    initialPkgId && packages.some((p) => p.id === initialPkgId) ? initialPkgId : firstId,
  );
  useEffect(() => {
    if (!selectedId && packages.length > 0) setSelectedId(packages[0].id);
  }, [packages]);

  const selectedPkg = packages.find((p) => p.id === selectedId) ?? packages[0];

  if (loading) {
    return (
      <div className="space-y-2">
        {[...Array(5)].map((_, i) => (
          <Skeleton key={i} className="h-14 w-full rounded-xl" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <h2 className="text-base font-bold text-pnp-textPrimary">Choose a token package</h2>
      <p className="text-xs text-pnp-textSecondary mb-2">
        Use them to DM Santino (60 Ru$h each), tip on stage, and unlock performer content.
      </p>

      {packages.map((pkg) => {
        const isSelected = pkg.id === selectedId;
        return (
          <button
            key={pkg.id}
            type="button"
            onClick={() => setSelectedId(pkg.id)}
            className={[
              "w-full text-left px-3 py-3 sm:p-4 rounded-xl border-2 transition-all duration-200 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-pnp-accent",
              isSelected
                ? "border-pnp-accent bg-pnp-accent/10"
                : "border-pnp-border bg-pnp-surface hover:border-pnp-controlBorder",
            ].join(" ")}
            style={{ touchAction: "manipulation", WebkitTapHighlightColor: "transparent" }}
            aria-pressed={isSelected}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Zap className="w-4 h-4 flex-shrink-0 text-amber-400" aria-hidden="true" />
                <span className="font-semibold text-pnp-textPrimary text-sm">{pkg.label}</span>
              </div>
              <div className="flex-shrink-0 text-right">
                <div className="text-xl font-black text-pnp-textPrimary">{fmt(pkg.usd)}</div>
                <p className="text-[10px] text-pnp-textSecondary">USD</p>
              </div>
            </div>
          </button>
        );
      })}

      <button
        type="button"
        disabled={!selectedPkg}
        onClick={() => selectedPkg && onSelect(selectedPkg)}
        className="w-full h-12 mt-2 rounded-xl font-bold text-sm text-white transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-pnp-accent disabled:opacity-50"
        style={{ background: "#D4007A" }}
      >
        {selectedPkg ? `Continue — ${fmt(selectedPkg.usd)}` : "Select a package"}
      </button>
    </div>
  );
}

// ── Step 2: Account (headless email OTP) ──────────────────────────────────────

interface AccountStepProps {
  onDone: () => void;
  onEmailCapture: (email: string) => void;
  /** Email pre-filled from the user's existing PNPtv session profile */
  initialEmail?: string;
  /** When set, renders a "Logged in as" confirmation banner at the top */
  loggedInEmail?: string | null;
  /** Session's last login method. When "google" we fast-path to Privy's Google
   * OAuth (one-click, no OTP) instead of auto-sending an email code. */
  lastLoginMethod?: string | null;
}

// Returns true (account exists), false (confirmed no account), or null (network/server error — uncertain).
// Aborts after 5s and treats that as uncertain (null) rather than blocking the user.
async function checkPnptvAccount(email: string): Promise<boolean | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`/api/checkout/account-check?email=${encodeURIComponent(email)}`, {
      credentials: "include",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.hasAccount === true;
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") return null;
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function AccountStep({ onDone, onEmailCapture, initialEmail = "", loggedInEmail, lastLoginMethod }: AccountStepProps) {
  const { ready, authenticated, user } = usePrivy();
  const { sendCode, loginWithCode, state } = useLoginWithEmail();
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  // Hoisted ahead of useLoginWithOAuth because its onError closure sets it.
  const [googleFastPathFailed, setGoogleFastPathFailed] = useState(false);
  const { initOAuth } = useLoginWithOAuth({
    onComplete: () => { setGoogleLoading(false); setGoogleError(null); },
    onError: () => {
      setGoogleLoading(false);
      setGoogleError("Google sign-in failed. Use your email below.");
      // If this error came from the Google-session fast-path, trigger the OTP
      // fallback so the user is never stranded on an unusable button.
      setGoogleFastPathFailed(true);
    },
  });

  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [noAccountEmail, setNoAccountEmail] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [loggedInBannerDismissed, setLoggedInBannerDismissed] = useState(false);
  // When the typed email doesn't match the user's logged-in session email,
  // we pause and ask the user to confirm — prevents silent orphan payments
  // from typos (e.g. "alice@gmai.com" instead of "alice@gmail.com").
  const [mismatchPending, setMismatchPending] = useState<string | null>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const accountCheckedRef = useRef(false);

  // After Privy auth, verify the email has a PNPtv account before proceeding.
  // null result (network/server error) is treated as "uncertain" → proceed rather than block.
  const proceedIfAccountExists = useCallback(async (resolvedEmail: string) => {
    setChecking(true);
    const result = await checkPnptvAccount(resolvedEmail);
    setChecking(false);
    if (result !== false) {
      onEmailCapture(resolvedEmail);
      onDone();
    } else {
      setNoAccountEmail(resolvedEmail);
    }
  }, [onDone, onEmailCapture]);

  // Skip step if already authenticated via Privy
  useEffect(() => {
    if (!ready || !authenticated) return;
    if (accountCheckedRef.current) return;
    accountCheckedRef.current = true;
    const emailAccount = user?.linkedAccounts?.find(
      (a): a is { type: "email"; address: string } & typeof a => a.type === "email",
    );
    const resolvedEmail = emailAccount?.address || email;
    if (resolvedEmail) void proceedIfAccountExists(resolvedEmail);
    else onDone();
  }, [ready, authenticated]); // eslint-disable-line react-hooks/exhaustive-deps

  // For Google-login users, surface a one-click "Continue with Google" card
  // instead of auto-sending an OTP. The browser is already signed into Google
  // so Privy's OAuth flow returns in ~2s with no inbox step. Non-Google users
  // get the Phase 1 auto-OTP behavior. If the user dismisses or OAuth fails,
  // we fall back to the OTP form.
  const isGoogleSession = lastLoginMethod === "google" && !!initialEmail;

  useEffect(() => {
    if (!ready || authenticated) return; // handled by the auth effect above
    if (!initialEmail) return;
    if (accountCheckedRef.current) return;
    if (isGoogleSession) return; // Google path renders a dedicated CTA; do not auto-OTP.
    accountCheckedRef.current = true;
    (async () => {
      try {
        await sendCode({ email: initialEmail });
        // sendCode moves state to "awaiting-code-input" → the "Check your email" screen renders.
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("already_authenticated") || msg.includes("already authenticated")) {
          void proceedIfAccountExists(initialEmail);
        }
        // Otherwise: silently fall back to the manual email form (initialEmail already pre-filled).
      }
    })();
  }, [ready, authenticated, initialEmail, isGoogleSession]); // eslint-disable-line react-hooks/exhaustive-deps

  // If the Google fast-path fails (popup blocked, cancelled, OAuth error),
  // fall back to auto-OTP so the user isn't stranded.
  useEffect(() => {
    if (!ready || authenticated) return;
    if (!googleFastPathFailed) return;
    if (!initialEmail) return;
    if (accountCheckedRef.current) return;
    accountCheckedRef.current = true;
    (async () => {
      try {
        await sendCode({ email: initialEmail });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("already_authenticated") || msg.includes("already authenticated")) {
          void proceedIfAccountExists(initialEmail);
        }
      }
    })();
  }, [ready, authenticated, initialEmail, googleFastPathFailed]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    emailInputRef.current?.focus();
  }, []);

  const isSending = state.status === "sending-code";
  const isSubmitting = state.status === "submitting-code";
  const needsCode = state.status === "awaiting-code-input" || state.status === "submitting-code";

  const actuallySendCode = async (targetEmail: string) => {
    try {
      await sendCode({ email: targetEmail });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("already_authenticated") || msg.includes("already authenticated")) {
        void proceedIfAccountExists(targetEmail);
      } else {
        setLocalError("Could not send code. Please try again.");
      }
    }
  };

  const handleSendCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setLocalError("Please enter a valid email address.");
      return;
    }
    // If the user is logged in and typed a different email than their account,
    // pause and confirm — prevents orphan payments from typos.
    if (loggedInEmail && email.trim().toLowerCase() !== loggedInEmail.trim().toLowerCase()) {
      setMismatchPending(email.trim());
      return;
    }
    await actuallySendCode(email);
  };

  const handleSubmitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (code.length < 4) return;
    setLocalError(null);
    try {
      await loginWithCode({ code });
      // authenticated useEffect fires → proceedIfAccountExists
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("already_authenticated")) {
        void proceedIfAccountExists(email);
      } else if (msg.includes("invalid") || msg.includes("expired")) {
        setLocalError("Invalid or expired code. Try again.");
        setCode("");
      } else {
        setLocalError("Verification failed. Please try again.");
      }
    }
  };

  if (!ready || checking) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </div>
    );
  }

  // Email mismatch guard — the user is logged in as A but typed B at checkout.
  // Confirm before sending the OTP so a typo doesn't create an orphan payment.
  if (mismatchPending && loggedInEmail) {
    return (
      <div className="space-y-5 text-center">
        <div
          className="w-12 h-12 rounded-xl flex items-center justify-center mx-auto"
          style={{ background: "rgba(255,169,10,0.10)", border: "1px solid rgba(255,169,10,0.30)" }}
        >
          <AlertTriangle className="w-5 h-5" style={{ color: "#FFA90A" }} aria-hidden="true" />
        </div>
        <div>
          <h2 className="text-xl font-bold text-pnp-textPrimary mb-1">Different email?</h2>
          <p className="text-sm text-pnp-textSecondary">
            You're logged in as{" "}
            <span className="font-semibold text-pnp-textPrimary">{loggedInEmail}</span>{" "}
            but you entered{" "}
            <span className="font-semibold text-pnp-textPrimary">{mismatchPending}</span>.
            Your payment would be linked to the second email — your current account will not get access.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setEmail(loggedInEmail);
            setMismatchPending(null);
            void actuallySendCode(loggedInEmail);
          }}
          className="w-full h-12 rounded-xl font-bold text-sm text-white transition-all duration-150 active:scale-[0.98]"
          style={{ background: "#D4007A" }}
        >
          Use my account email ({loggedInEmail})
        </button>
        <button
          type="button"
          onClick={() => {
            const chosen = mismatchPending;
            setMismatchPending(null);
            void actuallySendCode(chosen);
          }}
          className="w-full h-11 rounded-xl text-sm text-pnp-textSecondary hover:text-pnp-textPrimary bg-transparent border border-pnp-controlBorder transition-colors"
        >
          Continue with {mismatchPending} anyway
        </button>
      </div>
    );
  }

  if (noAccountEmail) {
    return (
      <div className="space-y-5 text-center">
        <div
          className="w-12 h-12 rounded-xl flex items-center justify-center mx-auto"
          style={{ background: "rgba(255,69,58,0.10)", border: "1px solid rgba(255,69,58,0.25)" }}
        >
          <AlertTriangle className="w-5 h-5 text-pnp-error" aria-hidden="true" />
        </div>
        <div>
          <h2 className="text-xl font-bold text-pnp-textPrimary mb-1">Account not found</h2>
          <p className="text-sm text-pnp-textSecondary">
            <span className="font-medium text-pnp-textPrimary">{noAccountEmail}</span> isn't registered on PNPtv.
            Create a free account first so your purchase can be activated.
          </p>
        </div>
        <a
          href={`/?register=1`}
          className="w-full h-12 rounded-xl font-bold text-sm text-white flex items-center justify-center transition-all duration-150 active:scale-[0.98]"
          style={{ background: "#D4007A" }}
        >
          Create free account →
        </a>
        <button
          type="button"
          onClick={() => setNoAccountEmail(null)}
          className="w-full text-center text-xs text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors"
        >
          Use a different email
        </button>
      </div>
    );
  }

  const isPreFilled = !!initialEmail && email === initialEmail && !needsCode;

  // Google fast-path — presented ONLY to users whose PNPtv session came from
  // Google and who haven't yet authenticated to Privy CHECKOUT. One click,
  // Google silently re-approves, zero OTP. Falls back via setGoogleFastPathFailed.
  if (isGoogleSession && !googleFastPathFailed && !authenticated && !needsCode) {
    return (
      <div className="space-y-5">
        <div className="text-center mb-2">
          <div
            className="w-12 h-12 rounded-xl flex items-center justify-center mx-auto mb-3"
            style={{ background: "rgba(66,133,244,0.12)", border: "1px solid rgba(66,133,244,0.30)" }}
          >
            <svg width="22" height="22" viewBox="0 0 48 48" aria-hidden="true">
              <path fill="#4285F4" d="M44.5 20H24v8.5h11.7C34.2 33.6 29.7 37 24 37c-7.2 0-13-5.8-13-13s5.8-13 13-13c3.1 0 6 1.1 8.1 3l6.4-6.4C34.5 4.5 29.5 2.5 24 2.5 12.7 2.5 3.5 11.7 3.5 23S12.7 43.5 24 43.5c10.7 0 20-7.8 20-20.5 0-1.4-.1-2.7-.5-4z"/>
              <path fill="#34A853" d="M6.3 14.7l7 5.1C15.1 16 19.2 13 24 13c3.1 0 6 1.1 8.1 3l6.4-6.4C34.5 4.5 29.5 2.5 24 2.5c-7.5 0-14 4.3-17.7 10.7z"/>
              <path fill="#FBBC05" d="M24 43.5c5.4 0 10.3-1.8 14.1-5L31 32.8c-2 1.4-4.5 2.2-7 2.2-5.6 0-10.4-3.8-12.1-9l-6.9 5.3C7.8 39 15.4 43.5 24 43.5z"/>
              <path fill="#EA4335" d="M44.5 20H24v8.5h11.7c-.8 2.4-2.4 4.5-4.5 5.8l6.9 5.4c4-3.8 6.4-9.4 6.4-15.7 0-1.4-.1-2.7-.5-4z"/>
            </svg>
          </div>
          <h2 className="text-xl font-bold text-pnp-textPrimary mb-1">Continue your checkout</h2>
          <p className="text-sm text-pnp-textSecondary">
            Signed in as{" "}
            <span className="font-semibold text-pnp-textPrimary">{initialEmail}</span>.
            One click to continue — no code needed.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setGoogleLoading(true);
            setGoogleError(null);
            // Privy Checkout app's OAuth allowlist has /subscribe but not /checkout.
            // SDK reads window.location.href for redirect_to — masquerade as
            // /subscribe; SubscribeRedirect forwards privy_oauth_* back here.
            if (window.location.pathname === "/checkout") {
              window.history.replaceState({}, "", "/subscribe" + window.location.search);
            }
            initOAuth({ provider: "google" });
          }}
          disabled={googleLoading}
          className="w-full h-12 rounded-xl font-semibold text-sm flex items-center justify-center gap-3 transition-all duration-150 active:scale-[0.98] disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-white"
          style={{ background: "#fff", color: "#1f1f1f", border: "1px solid #dadce0" }}
        >
          {googleLoading ? (
            <div className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" aria-hidden="true" />
          ) : (
            <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
              <path fill="#4285F4" d="M44.5 20H24v8.5h11.7C34.2 33.6 29.7 37 24 37c-7.2 0-13-5.8-13-13s5.8-13 13-13c3.1 0 6 1.1 8.1 3l6.4-6.4C34.5 4.5 29.5 2.5 24 2.5 12.7 2.5 3.5 11.7 3.5 23S12.7 43.5 24 43.5c10.7 0 20-7.8 20-20.5 0-1.4-.1-2.7-.5-4z"/>
              <path fill="#34A853" d="M6.3 14.7l7 5.1C15.1 16 19.2 13 24 13c3.1 0 6 1.1 8.1 3l6.4-6.4C34.5 4.5 29.5 2.5 24 2.5c-7.5 0-14 4.3-17.7 10.7z"/>
              <path fill="#FBBC05" d="M24 43.5c5.4 0 10.3-1.8 14.1-5L31 32.8c-2 1.4-4.5 2.2-7 2.2-5.6 0-10.4-3.8-12.1-9l-6.9 5.3C7.8 39 15.4 43.5 24 43.5z"/>
              <path fill="#EA4335" d="M44.5 20H24v8.5h11.7c-.8 2.4-2.4 4.5-4.5 5.8l6.9 5.4c4-3.8 6.4-9.4 6.4-15.7 0-1.4-.1-2.7-.5-4z"/>
            </svg>
          )}
          <span>{googleLoading ? "Connecting…" : `Continue as ${initialEmail}`}</span>
        </button>

        {googleError && (
          <p className="text-xs text-pnp-error text-center">{googleError}</p>
        )}

        <button
          type="button"
          onClick={() => setGoogleFastPathFailed(true)}
          className="w-full text-center text-xs text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors"
        >
          Use email instead
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* "Logged in as" confirmation banner — shown when session email is known */}
      {loggedInEmail && !loggedInBannerDismissed && !needsCode && (
        <div
          className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-xs"
          style={{ background: "rgba(212,0,122,0.07)", border: "1px solid rgba(212,0,122,0.20)" }}
          role="status"
        >
          <span className="text-pnp-textSecondary min-w-0">
            Logged in as{" "}
            <span className="font-semibold text-pnp-textPrimary truncate">{loggedInEmail}</span>
          </span>
          <button
            type="button"
            onClick={() => setLoggedInBannerDismissed(true)}
            className="flex-shrink-0 text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors"
            aria-label="Dismiss"
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      <div className="text-center mb-2">
        <div
          className="w-12 h-12 rounded-xl flex items-center justify-center mx-auto mb-3"
          style={{
            background: "rgba(212,0,122,0.12)",
            border: "1px solid rgba(212,0,122,0.25)",
          }}
        >
          <Mail className="w-5 h-5" style={{ color: "#D4007A" }} aria-hidden="true" />
        </div>
        <h2 className="text-xl font-bold text-pnp-textPrimary mb-1">
          {needsCode ? "Check your email" : "Your email"}
        </h2>
        <p className="text-sm text-pnp-textSecondary">
          {needsCode
            ? `We sent a 6-digit code to ${email}`
            : "We'll send your access confirmation here"}
        </p>
      </div>

      {!needsCode && (
        <>
          {/* Google OAuth — fastest path; Privy handles the popup internally */}
          <button
            type="button"
            onClick={() => {
              setGoogleLoading(true);
              setGoogleError(null);
              if (window.location.pathname === "/checkout") {
                window.history.replaceState({}, "", "/subscribe" + window.location.search);
              }
              initOAuth({ provider: "google" });
            }}
            disabled={googleLoading}
            className="w-full h-12 rounded-xl font-semibold text-sm flex items-center justify-center gap-3 transition-all duration-150 active:scale-[0.98] disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-white"
            style={{ background: "#fff", color: "#1f1f1f", border: "1px solid #dadce0" }}
            aria-label="Continue with Google"
          >
            {googleLoading ? (
              <div className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" aria-hidden="true" />
            ) : (
              <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
                <path fill="#4285F4" d="M44.5 20H24v8.5h11.7C34.2 33.6 29.7 37 24 37c-7.2 0-13-5.8-13-13s5.8-13 13-13c3.1 0 6 1.1 8.1 3l6.4-6.4C34.5 4.5 29.5 2.5 24 2.5 12.7 2.5 3.5 11.7 3.5 23S12.7 43.5 24 43.5c10.7 0 20-7.8 20-20.5 0-1.4-.1-2.7-.5-4z"/>
                <path fill="#34A853" d="M6.3 14.7l7 5.1C15.1 16 19.2 13 24 13c3.1 0 6 1.1 8.1 3l6.4-6.4C34.5 4.5 29.5 2.5 24 2.5c-7.5 0-14 4.3-17.7 10.7z"/>
                <path fill="#FBBC05" d="M24 43.5c5.4 0 10.3-1.8 14.1-5L31 32.8c-2 1.4-4.5 2.2-7 2.2-5.6 0-10.4-3.8-12.1-9l-6.9 5.3C7.8 39 15.4 43.5 24 43.5z"/>
                <path fill="#EA4335" d="M44.5 20H24v8.5h11.7c-.8 2.4-2.4 4.5-4.5 5.8l6.9 5.4c4-3.8 6.4-9.4 6.4-15.7 0-1.4-.1-2.7-.5-4z"/>
              </svg>
            )}
            <span>{googleLoading ? "Connecting…" : "Continue with Google"}</span>
          </button>
          {googleError && (
            <p className="text-xs text-pnp-error text-center -mt-1">{googleError}</p>
          )}
          <div className="flex items-center gap-3">
            <div className="flex-1 h-px bg-pnp-border" />
            <span className="text-xs text-pnp-textSecondary">or use email</span>
            <div className="flex-1 h-px bg-pnp-border" />
          </div>
        </>
      )}

      {!needsCode ? (
        <form onSubmit={handleSendCode} className="space-y-3" noValidate>
          <input
            ref={emailInputRef}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            autoComplete="email"
            required
            className="w-full h-12 px-4 rounded-xl border border-pnp-controlBorder text-pnp-textPrimary text-sm bg-pnp-surface placeholder:text-pnp-textSecondary/50 focus:outline-none focus:ring-2 focus:ring-pnp-accent transition-all"
            aria-label="Email address"
            aria-describedby={isPreFilled ? "account-step-prefill-hint" : undefined}
          />
          {/* "Using your account email" hint when email is pre-filled from session */}
          {isPreFilled && (
            <p id="account-step-prefill-hint" className="text-xs text-pnp-textSecondary px-1">
              Using your account email
            </p>
          )}
          {localError && (
            <div className="flex items-start gap-2 text-xs text-pnp-error" role="alert">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{localError}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={isSending || !email}
            className="w-full h-12 rounded-xl font-bold text-sm text-white transition-all duration-150 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-pnp-accent"
            style={{ background: "#D4007A" }}
          >
            {isSending ? (
              <span className="flex items-center justify-center gap-2">
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" aria-hidden="true" />
                Sending code…
              </span>
            ) : (
              "Continue"
            )}
          </button>
        </form>
      ) : (
        <form onSubmit={handleSubmitCode} className="space-y-3" noValidate>
          <input
            type="text"
            inputMode="numeric"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="000000"
            autoFocus
            autoComplete="one-time-code"
            className="w-full h-14 px-4 rounded-xl border border-pnp-controlBorder text-pnp-textPrimary text-center text-2xl font-bold tracking-widest bg-pnp-surface placeholder:text-pnp-textSecondary/30 focus:outline-none focus:ring-2 focus:ring-pnp-accent"
            aria-label="Verification code"
          />
          {localError && (
            <div className="flex items-start gap-2 text-xs text-pnp-error" role="alert">
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{localError}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={isSubmitting || code.length < 4}
            className="w-full h-12 rounded-xl font-bold text-sm text-white transition-all duration-150 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-pnp-accent"
            style={{ background: "#D4007A" }}
          >
            {isSubmitting ? (
              <span className="flex items-center justify-center gap-2">
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" aria-hidden="true" />
                Verifying…
              </span>
            ) : (
              "Verify & Continue"
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setCode("");
              setLocalError(null);
              void sendCode({ email });
            }}
            className="w-full text-center text-xs text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors focus-visible:outline-none"
          >
            Resend code
          </button>
        </form>
      )}
    </div>
  );
}

// ── Step 3: Pay ────────────────────────────────────────────────────────────────

interface PayStepProps {
  label: string;
  sublabel: string;
  amountUsd: number;
  durationDays?: number;
  email: string;
  receiverAddress: string;
  geoCountry?: string | null;
  geoRate?: number | null;
  planId?: string | null;
  onBack: () => void;
  onSuccess: (wasAlreadyActive?: boolean, pending?: boolean) => void;
  verifyFn: (args: { privyUserId: string; email?: string; txHash?: string; embeddedWalletAddress?: string; onrampResult?: Record<string, unknown> }, token?: string | null) => Promise<{ ok: boolean; wasAlreadyActive?: boolean; pending?: boolean }>;
}

function PayStep({ label, sublabel, amountUsd, durationDays, email, receiverAddress, geoCountry, geoRate, planId, onBack, onSuccess, verifyFn }: PayStepProps) {
  const { user, getAccessToken } = usePrivy();
  const { depositFunds } = useDepositFunds();
  const { wallets } = useWallets();
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Privy-managed embedded wallet — used to pass embeddedWalletAddress to verifyFn
  // so the reconciler can sweep USDC if the on-ramp settles to the embedded wallet.
  const embeddedWallet = wallets.find(w => w.walletClientType === "privy");

  const gross = Number(grossUpForOnramp(amountUsd));
  const fee = +(gross - amountUsd).toFixed(2);
  const monthlyEq = durationDays && durationDays >= 365
    ? (amountUsd / 12).toFixed(2)
    : null;
  const localEq = fmtLocalCurrency(gross, geoCountry, geoRate);

  const isUserCancel = (err: unknown): boolean => {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    return msg.includes("cancel") || msg.includes("exit") || msg.includes("closed") ||
      msg.includes("user_exited") || msg.includes("user closed");
  };

  const tryPay = async (provider: "swapped" | "moonpay") => {
    return await depositFunds({
      destination: { wallet: receiverAddress, asset: "usdc" as const, chain: "base" as const },
      fiat: {
        environment: "production" as const,
        defaultAmount: String(gross),
        // "swapped" is passed as any — Privy shows the full provider selector
        // and routes USDC directly to destination.wallet (confirmed on-chain).
        // This is the Oct 28 provider that produced real tx hashes at Carlos's address.
        preferredProvider: provider as any,
        source: { defaultAsset: "usd" as any },
      },
    });
  };

  const handlePay = async () => {
    if (paying) return;
    setPaying(true);
    setError(null);

    try {
      let result;
      let attemptedProvider: "swapped" | "moonpay" = "swapped";
      let swappedError: string | null = null;
      try {
        result = await tryPay("swapped");
      } catch (swappedErr) {
        if (isUserCancel(swappedErr)) throw swappedErr;
        swappedError = swappedErr instanceof Error ? swappedErr.message : String(swappedErr);
        attemptedProvider = "moonpay";
        result = await tryPay("moonpay");
      }

      if (!user) {
        throw new Error("Session expired. Please refresh the page and try again.");
      }
      if (result.method === "fiat" && (result.status === "confirmed" || result.status === "submitted")) {
        const token = await getAccessToken();
        // Privy may have created the embedded wallet during the on-ramp.
        // user.linkedAccounts is updated synchronously before depositFunds
        // resolves, while useWallets() may lag a render cycle.
        const freshEmbeddedAddr =
          (user.linkedAccounts as Array<{type:string; walletClientType?:string; address?:string}>)
            ?.find(a => a.type === "wallet" && a.walletClientType === "privy")?.address
          ?? embeddedWallet?.address;
        // Capture provider telemetry so the reconciler / support can tell
        // which on-ramp provider accepted the session when USDC fails to
        // land. The Privy SDK result type only exposes method+status, but
        // the runtime object often has extra fields (session id, tx hash);
        // flatten any top-level primitives.
        const onrampResult: Record<string, unknown> = {
          attemptedProvider,
          method: result.method,
          status: result.status,
        };
        if (swappedError) onrampResult.swappedError = swappedError.slice(0, 256);
        for (const [k, v] of Object.entries(result as Record<string, unknown>)) {
          if (k in onrampResult) continue;
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            onrampResult[k] = v;
          }
        }
        const verifyArgs = {
          privyUserId: user.id,
          email: email || undefined,
          embeddedWalletAddress: freshEmbeddedAddr,
          onrampResult,
        };
        await verifyFn(verifyArgs, token);
        onSuccess();
      } else {
        throw new Error("Payment completed but the result was unexpected. Please contact support — your payment was received.");
      }
    } catch (err: unknown) {
      if (isUserCancel(err)) {
        setError(null);
      } else {
        const msg = err instanceof Error ? err.message : "Payment failed. Please try again.";
        setError(msg);
      }
    } finally {
      setPaying(false);
    }
  };

  return (
    <div className="space-y-5">
      <h2 className="text-lg font-bold text-pnp-textPrimary mb-1">Review your order</h2>

      {/* Order summary */}
      <div
        className="rounded-xl border overflow-hidden"
        style={{ borderColor: "rgba(212,0,122,0.2)" }}
      >
        <div className="p-4" style={{ background: "rgba(212,0,122,0.05)" }}>
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-semibold text-pnp-textPrimary text-sm">{label}</p>
              <p className="text-xs text-pnp-textSecondary mt-0.5">{sublabel}</p>
            </div>
          </div>
        </div>
        <div
          className="px-4 pt-3 pb-1 flex items-center justify-between border-t"
          style={{ borderColor: "rgba(255,255,255,0.06)" }}
        >
          <span className="text-xs text-pnp-textSecondary">Amount</span>
          <span className="text-xs text-pnp-textPrimary">{fmt(amountUsd)}</span>
        </div>
        <div className="px-4 pb-3 flex items-center justify-between">
          <span className="text-xs text-pnp-textSecondary">Includes card processing</span>
          <span className="text-xs text-pnp-textSecondary">{fmt(fee)}</span>
        </div>
        <div
          className="px-4 py-3 flex items-center justify-between border-t"
          style={{ borderColor: "rgba(255,255,255,0.06)", background: "rgba(212,0,122,0.04)" }}
        >
          <div>
            <span className="text-sm font-semibold text-pnp-textPrimary">Total due today</span>
            {monthlyEq && (
              <p className="text-[11px] text-pnp-textSecondary/60 mt-0.5">= ${monthlyEq}/mo</p>
            )}
            {localEq && (
              <p className="text-[11px] text-pnp-textSecondary/60 mt-0.5">{localEq}</p>
            )}
          </div>
          <span className="text-xl font-black text-pnp-textPrimary">{fmt(gross)}</span>
        </div>
      </div>

      {/* Error */}
      {error && (
        <div
          className="flex items-start gap-3 p-4 rounded-xl border"
          style={{ background: "rgba(255,69,58,0.08)", borderColor: "rgba(255,69,58,0.25)" }}
          role="alert"
        >
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-pnp-error" aria-hidden="true" />
          <p className="text-sm text-pnp-textSecondary">{error}</p>
        </div>
      )}

      <div className="space-y-3">
        <button
          type="button"
          onClick={handlePay}
          disabled={paying || !receiverAddress}
          className="w-full h-12 rounded-xl font-bold text-base text-white transition-all duration-150 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-pnp-accent"
          style={{ background: "#D4007A" }}
          aria-label={`Pay ${fmt(gross)}`}
        >
          {paying ? (
            <span className="flex items-center justify-center gap-2">
              <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" aria-hidden="true" />
              Processing…
            </span>
          ) : (
            <span className="flex items-center justify-center gap-2">
              <Shield className="w-4 h-4" aria-hidden="true" />
              Pay {fmt(gross)}
            </span>
          )}
        </button>

        {REMITLY_LINKS[planId ?? ""] && (
          <>
            <div className="flex items-center gap-2">
              <div className="flex-1 h-px bg-pnp-border/50" />
              <span className="text-[11px] text-pnp-textSecondary/50 font-medium">or</span>
              <div className="flex-1 h-px bg-pnp-border/50" />
            </div>
            <a
              href={REMITLY_LINKS[planId!].url}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full min-h-[48px] flex flex-col items-center justify-center gap-0.5 rounded-xl active:scale-[0.98] transition-all duration-150 no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-emerald-500"
              style={{ background: "linear-gradient(135deg, #059669, #0d9488)" }}
            >
              <span className="text-sm font-semibold text-white">💸 {REMITLY_LINKS[planId!].label}</span>
              <span className="text-[11px] text-emerald-100">Bank transfer from USA · activates within 24 h</span>
            </a>
          </>
        )}

        <button
          type="button"
          onClick={onBack}
          disabled={paying}
          className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl text-sm font-medium text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pnp-accent/50"
          aria-label="Go back"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          Go back
        </button>
      </div>

      <p className="flex items-center justify-center gap-1.5 text-center text-[11px] text-pnp-textSecondary/50 leading-relaxed">
        <Lock className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
        Secured by Privy
      </p>
    </div>
  );
}

// ── Step 4: Success ────────────────────────────────────────────────────────────

interface SuccessStepProps {
  title?: string;
  subtitle?: string;
  ctaLabel?: string;
  returnUrl?: string;
  pending?: boolean;
  pendingSubtitle?: string;
}

function SuccessStep({
  title = "You're in!",
  subtitle = "Your membership is now active.",
  ctaLabel = "Start watching →",
  returnUrl = "/",
  pending = false,
  pendingSubtitle = "Your card was accepted. Access unlocks in a few minutes once the payment settles. You'll receive a confirmation email.",
}: SuccessStepProps) {
  const displayTitle = pending ? "Payment received!" : title;
  const displaySubtitle = pending ? pendingSubtitle : subtitle;
  const displayCta = pending ? "Back to home" : ctaLabel;

  return (
    <div className="text-center space-y-6 py-4">
      <div
        className="w-20 h-20 rounded-full flex items-center justify-center mx-auto"
        style={{
          background: pending
            ? "linear-gradient(135deg, rgba(234,179,8,0.25), rgba(234,179,8,0.08))"
            : "linear-gradient(135deg, rgba(16,185,129,0.25), rgba(16,185,129,0.08))",
          border: pending ? "2px solid rgba(234,179,8,0.4)" : "2px solid rgba(16,185,129,0.4)",
        }}
      >
        <CheckCircle
          className={pending ? "w-9 h-9 text-yellow-400" : "w-9 h-9 text-emerald-400"}
          aria-hidden="true"
        />
      </div>
      <div>
        <h2 className="text-2xl font-black text-pnp-textPrimary mb-1">{displayTitle}</h2>
        <p className="text-sm text-pnp-textSecondary">{displaySubtitle}</p>
      </div>
      <a
        href={returnUrl}
        className="w-full h-12 rounded-xl font-bold text-sm text-white flex items-center justify-center transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-pnp-accent"
        style={{ background: "#D4007A" }}
        aria-label={displayCta}
      >
        {displayCta}
      </a>
    </div>
  );
}

// ── Stripe return screen ──────────────────────────────────────────────────────

function StripeReturnScreen({ sessionId, returnUrl }: { sessionId: string; returnUrl: string }) {
  const [status, setStatus] = useState<"loading" | "success" | "pending" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    fetch(`/api/checkout/stripe/verify?session_id=${encodeURIComponent(sessionId)}`, {
      credentials: "include",
    })
      .then((r) => r.json())
      .then((data) => {
        if (data.ok) setStatus(data.pending ? "pending" : "success");
        else { setErrorMsg(data.error || "Verification failed"); setStatus("error"); }
      })
      .catch(() => { setErrorMsg("Network error — please contact support."); setStatus("error"); });
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (status === "loading") {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-12">
        <div className="w-8 h-8 border-2 border-pnp-accent border-t-transparent rounded-full animate-spin" aria-hidden="true" />
        <p className="text-sm text-pnp-textSecondary">Confirming your payment…</p>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className="space-y-4">
        <div
          className="flex items-start gap-3 p-4 rounded-xl border"
          style={{ background: "rgba(255,69,58,0.08)", borderColor: "rgba(255,69,58,0.25)" }}
          role="alert"
        >
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-pnp-error" aria-hidden="true" />
          <div>
            <p className="text-sm font-semibold text-pnp-textPrimary mb-0.5">Payment verification failed</p>
            <p className="text-xs text-pnp-textSecondary">{errorMsg}</p>
          </div>
        </div>
        <a
          href="/checkout"
          className="w-full h-12 rounded-xl font-bold text-sm text-white flex items-center justify-center transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pnp-accent/50"
          style={{ background: "#D4007A" }}
        >
          Try again
        </a>
      </div>
    );
  }

  return (
    <SuccessStep
      title={status === "pending" ? "Payment received!" : "You're in!"}
      subtitle={
        status === "pending"
          ? "Your membership will be active shortly once the payment settles."
          : "Your membership is now active."
      }
      ctaLabel="Start watching →"
      returnUrl={returnUrl}
      pending={status === "pending"}
    />
  );
}

// ── Call summary banner ───────────────────────────────────────────────────────

function CallSummaryBanner({ intent }: { intent: CallIntent }) {
  const slotLabel = intent.startAt
    ? new Date(intent.startAt).toLocaleString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "ASAP";

  return (
    <div
      className="px-4 py-3 border-b"
      style={{
        background: "rgba(212,0,122,0.06)",
        borderColor: "rgba(212,0,122,0.15)",
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-pnp-textSecondary uppercase tracking-wider mb-0.5">
            Private Call
          </p>
          <p className="text-sm font-bold text-pnp-textPrimary truncate">
            {intent.creatorName}
            {intent.creatorHandle ? (
              <span className="font-normal text-pnp-textSecondary"> @{intent.creatorHandle}</span>
            ) : null}
          </p>
          <p className="text-xs text-pnp-textSecondary mt-0.5">{intent.packageLabel}</p>
          <p className="text-xs text-pnp-textSecondary">{slotLabel}</p>
        </div>
        <div className="flex-shrink-0 text-right">
          <p className="text-lg font-black text-pnp-textPrimary">{fmt(intent.priceUsd)}</p>
          <p className="text-[10px] text-pnp-textSecondary">USD</p>
        </div>
      </div>
    </div>
  );
}

// ── Creator sub summary banner ────────────────────────────────────────────────

interface CreatorSubIntent {
  creatorId: string;
  creatorName: string;
  creatorHandle?: string;
  priceUsd: number;
}

function CreatorSubSummaryBanner({ intent }: { intent: CreatorSubIntent }) {
  return (
    <div
      className="px-4 py-3 border-b"
      style={{ background: "rgba(212,0,122,0.06)", borderColor: "rgba(212,0,122,0.15)" }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-pnp-textSecondary uppercase tracking-wider mb-0.5">
            Creator Subscription
          </p>
          <p className="text-sm font-bold text-pnp-textPrimary truncate">
            {intent.creatorName}
            {intent.creatorHandle ? (
              <span className="font-normal text-pnp-textSecondary"> @{intent.creatorHandle}</span>
            ) : null}
          </p>
          <p className="text-xs text-pnp-textSecondary mt-0.5">30-day access · No auto-renewal</p>
        </div>
        <div className="flex-shrink-0 text-right">
          <p className="text-lg font-black text-pnp-textPrimary">{fmt(intent.priceUsd)}</p>
          <p className="text-[10px] text-pnp-textSecondary">USD / mo</p>
        </div>
      </div>
    </div>
  );
}

// ── Inner checkout shell ──────────────────────────────────────────────────────

function CheckoutInner() {
  const params = new URLSearchParams(
    typeof window !== "undefined" ? window.location.search : "",
  );
  const promoCode = params.get("promo") || null;
  const promoExpired = params.get("promo_expired") || null;

  // If ?promo=CODE but no ?plan=, resolve the promo's base plan from the API
  // and hard-redirect so the PlanStep gets a clean ?plan= param.
  // For unauthenticated users (401), fall back to the public /promo/:code
  // server-side redirect which works without a session.
  useEffect(() => {
    if (!promoCode || params.get("plan")) return;
    fetch(`/api/webapp/promos/${encodeURIComponent(promoCode)}`, { credentials: "include" })
      .then((r) => {
        if (r.status === 401) {
          window.location.replace(`/promo/${encodeURIComponent(promoCode)}`);
          return null;
        }
        return r.json();
      })
      .then((d) => {
        if (!d) return;
        const planId = d?.promo?.basePlanId || d?.promo?.base_plan_id;
        if (planId) {
          const next = new URLSearchParams(window.location.search);
          next.set("plan", planId);
          next.delete("promo");
          window.location.replace(`/checkout?${next.toString()}`);
        }
      })
      .catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const stripeSessionId = params.get("stripe_ok");
  // Detect return from Stripe On-ramp (no dedicated return URL — user navigates back)
  const [stripeOnrampPending, setStripeOnrampPending] = useState<string | null>(() => {
    try { return sessionStorage.getItem("pnptv:stripe_onramp_pending"); } catch { return null; }
  });
  const initialPlanId = params.get("plan");
  const rawReturn = params.get("return") || "";
  const returnUrl = rawReturn.startsWith("/") && !rawReturn.startsWith("//") ? rawReturn : "/";
  const checkoutType = (params.get("type") || "") as CheckoutType;
  const initialPkgId = params.get("pkg");

  // Determine initial step
  const getInitialStep = (): CheckoutStep => {
    if (checkoutType === "call" || checkoutType === "creator_sub") return "account";
    // Tokens with a pre-selected pkg (e.g. from BuyRushModal) skip the picker —
    // AccountStep auto-advances for authenticated users, landing them on Pay.
    if (checkoutType === "tokens" && initialPkgId) return "account";
    return "plan";
  };

  const [step, setStep] = useState<CheckoutStep>(getInitialStep());
  const [alreadyActivePlan, setAlreadyActivePlan] = useState(false);
  const [pendingPayment, setPendingPayment] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<SubscriptionPlan | null>(null);
  const [selectedTokenPkg, setSelectedTokenPkg] = useState<TokenPackage | null>(null);
  const [tokenPackages, setTokenPackages] = useState<TokenPackage[]>([]);
  const [tokenPackagesLoading, setTokenPackagesLoading] = useState(false);
  const [callIntent, setCallIntent] = useState<CallIntent | null>(null);
  const [callIntentError, setCallIntentError] = useState(false);
  const [creatorSubIntent, setCreatorSubIntent] = useState<CreatorSubIntent | null>(null);
  const [creatorSubIntentError, setCreatorSubIntentError] = useState(false);
  const [email, setEmail] = useState("");
  const [receiverAddress, setReceiverAddress] = useState<string>("");
  const [configReady, setConfigReady] = useState(false);
  const [configRetrying, setConfigRetrying] = useState(false);
  const [showCryptoModal, setShowCryptoModal] = useState(false);
  const [pendingPlan, setPendingPlan] = useState<SubscriptionPlan | null>(null);
  const [profileEmail, setProfileEmail] = useState<string | null>(null);
  const [profileLastLogin, setProfileLastLogin] = useState<string | null>(null);
  const [geoCountry, setGeoCountry] = useState<string | null>(null);
  const [geoRate, setGeoRate] = useState<number | null>(null);

  // Pre-fetch the user's email so the crypto info modal can display it,
  // and pre-fill the AccountStep email input for returning users.
  useEffect(() => {
    getProfile()
      .then((r) => {
        if (r.profile?.email) {
          setProfileEmail(r.profile.email);
          setEmail(r.profile.email); // pre-fill the email input
        }
        if (r.profile?.lastLoginMethod) {
          setProfileLastLogin(r.profile.lastLoginMethod);
        }
      })
      .catch(() => {});
  }, []);

  // Fetch geo and store in component state so PayStep re-renders with local currency.
  useEffect(() => {
    fetch("/api/webapp/geo", { credentials: "include" })
      .then((r) => r.json())
      .then((d) => {
        if (d?.countryCode) setGeoCountry(d.countryCode);
        if (d?.exchangeRateUSD) setGeoRate(Number(d.exchangeRateUSD));
      })
      .catch(() => {});
  }, []);

  // Load receiver address from backend config. configReady + a non-empty
  // address gate the Pay step so depositFunds never fires without it.
  // Retries 3× (2s / 4s / 8s backoff) before giving up and showing the
  // "Checkout temporarily unavailable" banner.
  useEffect(() => {
    let cancelled = false;
    const delays = [0, 2000, 4000, 8000];
    const attempt = async () => {
      for (let i = 0; i < delays.length; i++) {
        if (cancelled) return;
        if (delays[i] > 0) {
          setConfigRetrying(true);
          await new Promise((r) => setTimeout(r, delays[i]));
        }
        if (cancelled) return;
        try {
          const r = await fetch("/api/checkout/config");
          const data = await r.json();
          const addr = typeof data?.receiverAddress === "string" ? data.receiverAddress : "";
          if (/^0x[a-fA-F0-9]{40}$/.test(addr)) {
            setReceiverAddress(addr);
            setConfigRetrying(false);
            setConfigReady(true);
            return;
          }
        } catch { /* continue to next attempt */ }
      }
      // All attempts exhausted — configReady=true with empty address triggers the error banner.
      setConfigRetrying(false);
      setConfigReady(true);
    };
    void attempt();
    return () => { cancelled = true; };
  }, []);

  // Fetch token packages from backend (single source of truth)
  useEffect(() => {
    if (checkoutType !== "tokens") return;
    setTokenPackagesLoading(true);
    getTokenPackages()
      .then((r) => { if (r.packages.length) setTokenPackages(r.packages); })
      .catch(() => {})
      .finally(() => setTokenPackagesLoading(false));
  }, [checkoutType]);

  // Auto-hydrate selectedTokenPkg when pkg is pre-chosen via URL
  // (BuyRushModal → /checkout?type=tokens&pkg=pkg_50). Without this, PayStep
  // refuses to render because verifyFn is null until a package is selected.
  useEffect(() => {
    if (checkoutType !== "tokens") return;
    if (!initialPkgId) return;
    if (selectedTokenPkg) return;
    if (!tokenPackages.length) return;
    const pkg = tokenPackages.find((p) => p.id === initialPkgId);
    if (pkg) setSelectedTokenPkg(pkg);
  }, [checkoutType, initialPkgId, tokenPackages, selectedTokenPkg]);

  // For call type: read intent from sessionStorage
  useEffect(() => {
    if (checkoutType !== "call") return;
    try {
      const raw = sessionStorage.getItem("pnptv:call_intent");
      if (!raw) { setCallIntentError(true); return; }
      const parsed = JSON.parse(raw) as CallIntent;
      setCallIntent(parsed);
    } catch {
      setCallIntentError(true);
    }
  }, [checkoutType]);

  // For creator_sub type: read intent from URL params
  useEffect(() => {
    if (checkoutType !== "creator_sub") return;
    const creatorId = params.get("creatorId");
    const creatorName = params.get("creatorName") || params.get("handle") || "Creator";
    const creatorHandle = params.get("handle") || undefined;
    const priceUsd = Number(params.get("price"));
    if (!creatorId || !priceUsd || priceUsd <= 0) { setCreatorSubIntentError(true); return; }
    setCreatorSubIntent({ creatorId, creatorName, creatorHandle, priceUsd });
  }, [checkoutType]); // eslint-disable-line react-hooks/exhaustive-deps

  const handlePlanSelect = useCallback((plan: SubscriptionPlan) => {
    setPendingPlan(plan);
    setShowCryptoModal(true);
  }, []);

  const handleTokenPkgSelect = useCallback((pkg: TokenPackage) => {
    setSelectedTokenPkg(pkg);
    setStep("account");
  }, []);

  // Compute display properties for PayStep
  const getPayStepProps = (): { label: string; sublabel: string; amountUsd: number } => {
    if (checkoutType === "tokens" && selectedTokenPkg) {
      return {
        label: `${selectedTokenPkg.label} Tokens`,
        sublabel: "Ru$h tokens",
        amountUsd: selectedTokenPkg.usd,
      };
    }
    if (checkoutType === "call" && callIntent) {
      return {
        label: `Private Call with ${callIntent.creatorHandle ? `@${callIntent.creatorHandle}` : callIntent.creatorName}`,
        sublabel: `Private call · ${callIntent.packageLabel}`,
        amountUsd: callIntent.priceUsd,
      };
    }
    if (checkoutType === "creator_sub" && creatorSubIntent) {
      return {
        label: `Subscribe to ${creatorSubIntent.creatorHandle ? `@${creatorSubIntent.creatorHandle}` : creatorSubIntent.creatorName}`,
        sublabel: `Creator subscription · 30 days`,
        amountUsd: creatorSubIntent.priceUsd,
      };
    }
    if (selectedPlan) {
      const tier = getPlanTier(selectedPlan);
      const days = selectedPlan.duration_days || selectedPlan.duration || 30;
      return {
        label: selectedPlan.display_name || selectedPlan.name,
        sublabel: `${durationLabel(days)} of ${tier} access`,
        amountUsd: selectedPlan.price,
      };
    }
    return { label: "", sublabel: "", amountUsd: 0 };
  };

  // Build verifyFn based on type
  const buildVerifyFn = (): ((args: { privyUserId: string; email?: string; txHash?: string; embeddedWalletAddress?: string; onrampResult?: Record<string, unknown> }, token?: string | null) => Promise<{ ok: boolean; wasAlreadyActive?: boolean; pending?: boolean }>) | null => {
    if (checkoutType === "tokens" && selectedTokenPkg) {
      return (args, token) => verifyTokenCheckout({ ...args, packageId: selectedTokenPkg.id }, token) as Promise<{ ok: boolean; wasAlreadyActive?: boolean; pending?: boolean }>;
    }
    if (checkoutType === "call" && callIntent) {
      return (args, token) =>
        verifyCallCheckout({
          ...args,
          packageId: callIntent.packageId,
          creatorId: callIntent.creatorId,
          startAt: callIntent.startAt,
          endAt: callIntent.endAt,
          clientNotes: callIntent.clientNotes,
        }, token) as Promise<{ ok: boolean; wasAlreadyActive?: boolean; pending?: boolean }>;
    }
    if (checkoutType === "creator_sub" && creatorSubIntent) {
      return (args, token) =>
        verifyCreatorSubCheckout({
          ...args,
          creatorId: creatorSubIntent.creatorId,
          priceUsd: creatorSubIntent.priceUsd,
        }, token) as Promise<{ ok: boolean; wasAlreadyActive?: boolean; pending?: boolean }>;
    }
    if (selectedPlan) {
      return (args, token) => verifyCheckout({ ...args, planId: selectedPlan.id }, token);
    }
    return null;
  };

  // Success step props
  const getSuccessProps = (): SuccessStepProps => {
    if (checkoutType === "tokens") {
      return {
        title: "Tokens credited! ⚡",
        subtitle: "Your Ru$h tokens have been added to your wallet.",
        pendingSubtitle: "Your card was accepted. Your Ru$h tokens will be credited to your wallet in a few minutes, once the payment settles.",
        ctaLabel: "Go to wallet →",
        returnUrl: "/settings/payments",
      };
    }
    if (checkoutType === "call") {
      return {
        title: "Call booked!",
        subtitle: "Your call has been confirmed.",
        pendingSubtitle: "Your card was accepted. Your call is booked automatically in a few minutes, once the payment settles. We'll notify you when it's confirmed.",
        ctaLabel: "Go home →",
        returnUrl: "/",
      };
    }
    if (checkoutType === "creator_sub") {
      return {
        title: "Subscribed!",
        subtitle: "You now have access to this creator's exclusive content.",
        pendingSubtitle: "Your card was accepted. Access unlocks in a few minutes once the payment settles.",
        ctaLabel: creatorSubIntent?.creatorHandle ? `Visit @${creatorSubIntent.creatorHandle} →` : "Go home →",
        returnUrl: creatorSubIntent?.creatorHandle ? `/profile/${creatorSubIntent.creatorHandle}` : "/",
      };
    }
    if (alreadyActivePlan) {
      return {
        title: "Already active",
        subtitle: "You already have this plan. No new charge was made.",
        ctaLabel: "Go home →",
        returnUrl,
      };
    }
    const planName = selectedPlan?.display_name || selectedPlan?.name || "membership";
    return {
      title: "You're in!",
      subtitle: `Your ${planName} is now active.`,
      ctaLabel: "Start watching →",
      returnUrl,
    };
  };

  const payStepProps = getPayStepProps();
  const verifyFn = buildVerifyFn();
  const successProps = getSuccessProps();

  // Unified back handler for the header arrow
  const handleBack = useCallback(() => {
    if (step === "success") { window.location.href = returnUrl; return; }
    if (step === "plan") { window.location.href = "/"; return; }
    if (step === "account") {
      if (checkoutType === "call" || checkoutType === "creator_sub") { window.location.href = returnUrl || "/"; return; }
      // Tokens arrived with a pre-selected pkg — no plan step exists to go back to.
      if (checkoutType === "tokens" && initialPkgId) { window.location.href = returnUrl; return; }
      setStep("plan");
      return;
    }
    if (step === "pay") { checkoutType === "call" ? setStep("account") : setStep("account"); }
  }, [step, checkoutType, initialPkgId, returnUrl]);

  // Shared header used by both the error state and normal flow
  const CheckoutHeader = (
    <header className="flex items-center h-[60px] px-2 border-b border-pnp-border flex-shrink-0 bg-pnp-background">
      <button
        type="button"
        onClick={handleBack}
        aria-label="Go back"
        className="w-[44px] h-[44px] flex items-center justify-center text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pnp-accent"
      >
        <ArrowLeft className="w-6 h-6" aria-hidden="true" />
      </button>
      <div className="flex-1 flex justify-center">
        <a href="/" aria-label="PNPtv! home" className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pnp-accent rounded-lg">
          <img src="/logo-lockup.webp" alt="PNPtv!" className="h-8 w-auto" />
        </a>
      </div>
      <div className="w-[44px] flex items-center justify-end text-pnp-textTertiary">
        <Lock className="w-4 h-4" aria-hidden="true" />
      </div>
    </header>
  );

  // Returning from Stripe On-ramp (pending payment in sessionStorage)
  if (stripeOnrampPending && !stripeSessionId && !params.get("plan")) {
    return (
      <div className="min-h-dvh w-full flex flex-col bg-pnp-background">
        <header className="flex items-center h-[60px] px-2 border-b border-pnp-border flex-shrink-0 bg-pnp-background">
          <div className="w-[44px]" />
          <div className="flex-1 flex justify-center">
            <a href="/" aria-label="PNPtv! home" className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pnp-accent rounded-lg">
              <img src="/logo-lockup.webp" alt="PNPtv!" className="h-8 w-auto" />
            </a>
          </div>
          <div className="w-[44px]" />
        </header>
        <main className="flex-1 flex flex-col items-center justify-start px-4 py-8 overflow-y-auto">
          <div className="w-full max-w-sm space-y-5">
            <SuccessStep
              title="Payment processing"
              subtitle="Your USDC purchase is being confirmed. Your membership will activate automatically in a few minutes — no action needed."
              pendingSubtitle="Your USDC purchase is being confirmed. Your membership will activate automatically in a few minutes — no action needed."
              ctaLabel="Got it →"
              returnUrl={returnUrl}
              pending={true}
            />
            <button
              type="button"
              onClick={() => {
                try { sessionStorage.removeItem("pnptv:stripe_onramp_pending"); } catch {}
                setStripeOnrampPending(null);
              }}
              className="w-full text-xs text-pnp-textSecondary/50 hover:text-pnp-textSecondary transition-colors text-center py-2"
            >
              Dismiss and start a new checkout
            </button>
          </div>
        </main>
      </div>
    );
  }

  // Returning from Stripe hosted checkout — bypass normal flow
  if (stripeSessionId) {
    return (
      <div className="min-h-dvh w-full flex flex-col bg-pnp-background">
        <header className="flex items-center h-[60px] px-2 border-b border-pnp-border flex-shrink-0 bg-pnp-background">
          <div className="w-[44px]" />
          <div className="flex-1 flex justify-center">
            <a href="/" aria-label="PNPtv! home" className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pnp-accent rounded-lg">
              <img src="/logo-lockup.webp" alt="PNPtv!" className="h-8 w-auto" />
            </a>
          </div>
          <div className="w-[44px]" />
        </header>
        <main className="flex-1 flex flex-col items-center justify-start px-4 py-8 overflow-y-auto">
          <div className="w-full max-w-sm">
            <StripeReturnScreen sessionId={stripeSessionId} returnUrl={returnUrl} />
          </div>
        </main>
      </div>
    );
  }

  // Call type: no intent found
  if (checkoutType === "call" && callIntentError) {
    return (
      <div className="min-h-dvh w-full flex flex-col bg-pnp-background">
        {CheckoutHeader}
        <div className="flex-1 flex flex-col items-center justify-center px-4 gap-4 text-center">
          <AlertTriangle className="w-8 h-8 text-pnp-error" aria-hidden="true" />
          <p className="text-sm text-pnp-textSecondary">
            No call booking found. Please go back and select a package.
          </p>
          <a href="/" className="text-sm font-semibold" style={{ color: "#D4007A" }}>
            ← Go back
          </a>
        </div>
      </div>
    );
  }

  // Creator sub type: invalid link
  if (checkoutType === "creator_sub" && creatorSubIntentError) {
    return (
      <div className="min-h-dvh w-full flex flex-col bg-pnp-background">
        {CheckoutHeader}
        <div className="flex-1 flex flex-col items-center justify-center px-4 gap-4 text-center">
          <AlertTriangle className="w-8 h-8 text-pnp-error" aria-hidden="true" />
          <p className="text-sm text-pnp-textSecondary">
            Invalid creator subscription link. Please go back and try again.
          </p>
          <a href="/" className="text-sm font-semibold" style={{ color: "#D4007A" }}>← Go back</a>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-dvh w-full flex flex-col bg-pnp-background">
      <Helmet>
        <title>Checkout — PNPtv!</title>
        <meta name="robots" content="noindex,nofollow" />
      </Helmet>

      {/* Crypto education modal — shown once when a plan is selected */}
      {showCryptoModal && (
        <CryptoInfoModal
          userEmail={profileEmail}
          onConfirm={() => {
            if (pendingPlan) setSelectedPlan(pendingPlan);
            setPendingPlan(null);
            setShowCryptoModal(false);
            setStep("account");
          }}
          onClose={() => {
            setPendingPlan(null);
            setShowCryptoModal(false);
          }}
        />
      )}

      {CheckoutHeader}

      <main className="flex-1 overflow-y-auto">
        <div className="max-w-lg mx-auto w-full px-4 pt-5 pb-12">
          <StepIndicator current={step} type={checkoutType} />

          {/* Call summary banner */}
          {checkoutType === "call" && callIntent && step !== "success" && (
            <div className="mb-4">
              <CallSummaryBanner intent={callIntent} />
            </div>
          )}

          {/* Creator sub summary banner */}
          {checkoutType === "creator_sub" && creatorSubIntent && step !== "success" && (
            <div className="mb-4">
              <CreatorSubSummaryBanner intent={creatorSubIntent} />
            </div>
          )}

          {/* Expired promo banner */}
          {promoExpired && step === "plan" && (
            <div
              className="mb-4 flex items-start gap-3 px-4 py-3 rounded-xl border text-sm"
              style={{ background: "rgba(255,69,58,0.08)", borderColor: "rgba(255,69,58,0.30)", color: "#FF453A" }}
              role="alert"
            >
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                The promo <strong>{promoExpired}</strong> has expired. Browse our current plans below.
              </span>
            </div>
          )}

          {/* Plan selection step */}
          {step === "plan" && checkoutType === "" && (
            <PlanStep initialPlanId={initialPlanId} onSelect={handlePlanSelect} />
          )}

          {/* Token package selection step */}
          {step === "plan" && checkoutType === "tokens" && (
            <TokenPackageStep packages={tokenPackages} loading={tokenPackagesLoading} initialPkgId={initialPkgId} onSelect={handleTokenPkgSelect} />
          )}

          {/* Account step */}
          {step === "account" && (
            <AccountStep
              onDone={() => setStep("pay")}
              onEmailCapture={setEmail}
              initialEmail={profileEmail ?? ""}
              loggedInEmail={profileEmail}
              lastLoginMethod={profileLastLogin}
            />
          )}

          {/* Pay step */}
          {step === "pay" && configRetrying && !receiverAddress && (
            <div
              className="flex items-center gap-3 p-4 mb-4 rounded-xl border"
              style={{ background: "rgba(212,0,122,0.07)", borderColor: "rgba(212,0,122,0.25)" }}
              role="status"
              aria-live="polite"
            >
              <div className="w-4 h-4 border-2 border-pnp-accent border-t-transparent rounded-full animate-spin flex-shrink-0" aria-hidden="true" />
              <p className="text-sm text-pnp-textSecondary">Retrying…</p>
            </div>
          )}
          {step === "pay" && configReady && !configRetrying && !receiverAddress && (
            <div
              className="flex items-start gap-3 p-4 mb-4 rounded-xl border"
              style={{ background: "rgba(255,69,58,0.08)", borderColor: "rgba(255,69,58,0.25)" }}
              role="alert"
            >
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-pnp-error" aria-hidden="true" />
              <p className="text-sm text-pnp-textSecondary">
                Checkout is temporarily unavailable. Please refresh the page in a minute — you have not been charged.
              </p>
            </div>
          )}
          {step === "pay" && verifyFn && (
            <PayStep
              label={payStepProps.label}
              sublabel={payStepProps.sublabel}
              amountUsd={payStepProps.amountUsd}
              durationDays={selectedPlan?.duration_days || selectedPlan?.duration || 0}
              email={email}
              receiverAddress={configReady ? receiverAddress : ""}
              geoCountry={geoCountry}
              geoRate={geoRate}
              planId={selectedPlan?.id ?? null}
              onBack={() => {
                if (checkoutType === "call") setStep("account");
                else setStep("account");
              }}
              onSuccess={(wasAlreadyActive, pending) => {
                if (checkoutType === "call") {
                  try { sessionStorage.removeItem("pnptv:call_intent"); } catch {}
                }
                setAlreadyActivePlan(!!wasAlreadyActive);
                setPendingPayment(!!pending);
                setStep("success");
              }}
              verifyFn={verifyFn}
            />
          )}

          {/* Success step */}
          {step === "success" && (
            <SuccessStep {...successProps} pending={pendingPayment} />
          )}

          {/* Footer */}
          <p className="mt-10 text-center text-[11px] text-pnp-textSecondary/40 leading-relaxed">
            <a href="/terms" className="underline decoration-dotted hover:text-pnp-textSecondary/70 transition-colors" target="_blank" rel="noopener noreferrer">Terms</a>
            {" · "}
            <a href="/privacy" className="underline decoration-dotted hover:text-pnp-textSecondary/70 transition-colors" target="_blank" rel="noopener noreferrer">Privacy</a>
          </p>
        </div>
      </main>
    </div>
  );
}

// ── Public export — wraps with its own PrivyProvider ─────────────────────────

const SANDBOX_APP_ID = "cmw0xudj800450gl3i8rywjkm";
const SANDBOX_HOSTNAME = "checkout.codigosdemujeres.com";

export default function Checkout() {
  const isSandbox = typeof window !== "undefined" && window.location.hostname === SANDBOX_HOSTNAME;
  const appId = isSandbox ? SANDBOX_APP_ID : (import.meta.env.VITE_PRIVY_CHECKOUT_APP_ID as string);
  const clientId = isSandbox ? undefined : (import.meta.env.VITE_PRIVY_CHECKOUT_CLIENT_DESKTOP as string | undefined);

  if (!appId) {
    return (
      <div
        className="min-h-dvh flex items-center justify-center p-6 text-center"
        style={{ background: "#121212" }}
      >
        <div>
          <p className="text-pnp-textPrimary font-semibold mb-2">Checkout unavailable</p>
          <p className="text-xs text-pnp-textSecondary">
            VITE_PRIVY_CHECKOUT_APP_ID is not configured.
          </p>
        </div>
      </div>
    );
  }

  return (
    <HelmetProvider>
      <PrivyProvider
        appId={appId}
        clientId={clientId}
        config={{
          defaultChain: base,
          supportedChains: [base],
          loginMethodsAndOrder: {
            // "google" required so useLoginWithOAuth({ provider: "google" })
            // in the Google fast-path can actually open the Privy OAuth flow.
            // Without it, initOAuth() silently no-ops and the user is stuck
            // on the "Continue as <email>" button forever.
            primary: ["email", "google"],
          },
          embeddedWallets: { ethereum: { createOnLogin: "off" } },
          appearance: {
            theme: "dark",
            accentColor: "#D4007A",
            logo: "/logo-lockup.webp",
          },
        }}
      >
        <CheckoutInner />
      </PrivyProvider>
    </HelmetProvider>
  );
}
