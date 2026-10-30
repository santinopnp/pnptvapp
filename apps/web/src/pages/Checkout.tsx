import React, { useState, useEffect, useCallback, useRef } from "react";
import { Helmet, HelmetProvider } from "react-helmet-async";
import {
  PrivyProvider,
  usePrivy,
  useLoginWithEmail,
  useDepositFunds,
} from "@privy-io/react-auth";
import { base } from "viem/chains";
import { Skeleton } from "@pnptv/ui-kit";
import type { SubscriptionPlan } from "@/lib/api";
import {
  CheckCircle,
  AlertTriangle,
  Mail,
  Shield,
  RefreshCw,
  Lock,
} from "lucide-react";

// ── Constants ─────────────────────────────────────────────────────────────────

const DEFAULT_RECEIVER = (import.meta.env.VITE_PRIVY_CHECKOUT_RECEIVER ||
  "0x5d213FDDa92B5F9A78bf09cB360838cDa1eF7ED8") as string;

// Meld/Swapped charges ~3.9% on LATAM credit cards.
// We gross-up so the platform receives the full plan price after the fee.
const MELD_FEE_PCT = 0.039;

const HIDDEN_PLAN_IDS = new Set([
  "prime-trial-3d",
  "lifetime80",
  "monthly-pass-promo-15",
  "yearly50",
  "lifetime100",
  "lifetime-pass",
  "mondays_spundays_promo_20",
]);
const MEMBER_PLAN_IDS = new Set(["member_monthly"]);

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmt(amount: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount);
}

function grossPrice(net: number): number {
  return Math.ceil((net / (1 - MELD_FEE_PCT)) * 100) / 100;
}

function durationLabel(days: number): string {
  if (days >= 36500) return "Lifetime";
  const years = Math.round(days / 365);
  if (days >= 365) return `${years} Year${years > 1 ? "s" : ""}`;
  const months = Math.round(days / 30);
  if (days >= 30) return `${months} Month${months > 1 ? "s" : ""}`;
  return `${days} Day${days > 1 ? "s" : ""}`;
}

function renewLabel(days: number): string {
  if (days >= 36500) return "Lifetime access";
  const years = Math.round(days / 365);
  if (days >= 365) return `Renews each year · ${years} yr`;
  const months = Math.round(days / 30);
  if (days >= 30) return `Renews each month · ${months} mo`;
  return `Renews every ${days} day${days > 1 ? "s" : ""}`;
}

function getPlanTier(plan: SubscriptionPlan): "PRIME" | "BASIC" {
  const t = (plan.tier || "").toLowerCase();
  return t === "member" || MEMBER_PLAN_IDS.has(plan.id) ? "BASIC" : "PRIME";
}

async function verifyCheckout(
  payload: { planId: string; privyUserId: string; email?: string },
  token?: string | null,
): Promise<{ ok: boolean; message?: string }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch("/api/checkout/verify", {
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

const STEPS: { key: CheckoutStep; label: string }[] = [
  { key: "plan", label: "Plan" },
  { key: "account", label: "Account" },
  { key: "pay", label: "Payment" },
  { key: "success", label: "Done" },
];
const STEP_INDEX: Record<CheckoutStep, number> = { plan: 0, account: 1, pay: 2, success: 3 };

function StepIndicator({ current }: { current: CheckoutStep }) {
  const currentIdx = STEP_INDEX[current];
  return (
    <div className="flex items-center justify-center mb-6" role="list" aria-label="Checkout steps">
      {STEPS.map((step, idx) => {
        const isDone = idx < currentIdx;
        const isActive = idx === currentIdx;
        const isLast = idx === STEPS.length - 1;
        return (
          <React.Fragment key={step.key}>
            <div className="flex flex-col items-center gap-1.5" role="listitem">
              <div
                className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold border"
                style={{
                  borderColor: isDone || isActive ? "var(--accent)" : "var(--border)",
                  background: isDone ? "var(--accent)" : "transparent",
                  color: isDone ? "#fff" : isActive ? "var(--accent)" : "var(--text-tertiary)",
                }}
                aria-current={isActive ? "step" : undefined}
              >
                {isDone ? (
                  <CheckCircle className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <span aria-hidden="true">{idx + 1}</span>
                )}
              </div>
              <span
                className="text-[10px] font-medium hidden sm:block"
                style={{ color: isActive ? "var(--text-primary)" : "var(--text-tertiary)" }}
              >
                {step.label}
              </span>
            </div>
            {!isLast && (
              <div
                className="h-px flex-1 mx-2 mb-5"
                style={{ background: isDone ? "var(--accent)" : "var(--border)" }}
                aria-hidden="true"
              />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

// ── Plan features section ─────────────────────────────────────────────────────

const PLAN_FEATURES = [
  { label: "Feed, Hangouts & Explore", prime: true, basic: true },
  { label: "Direct messages", prime: true, basic: true },
  { label: "Premium content & Prime channels", prime: true, basic: false },
  { label: "Private calls with creators", prime: true, basic: false },
  { label: "Live Main Stage", prime: true, basic: false },
];

const CHECK_PATH = "M5 12.5l4.5 4.5L19 7.5";
const CROSS_PATH = "M7 7l10 10M17 7L7 17";

function PlanFeatures({ tier }: { tier: "PRIME" | "BASIC" }) {
  const isPrime = tier === "PRIME";
  return (
    <div
      className="rounded-2xl border p-4 flex flex-col gap-3"
      style={{ background: "var(--surface)", borderColor: "var(--border)" }}
    >
      <h3
        className="text-[11px] font-semibold uppercase tracking-widest"
        style={{ color: "var(--text-tertiary)" }}
      >
        Includes
      </h3>
      {PLAN_FEATURES.map((f) => {
        const on = isPrime ? f.prime : f.basic;
        return (
          <div key={f.label} className="flex gap-3 items-center">
            <span
              className="flex-shrink-0 w-5 h-5 flex items-center justify-center"
              style={{ color: on ? "var(--success)" : "var(--control-border)" }}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d={on ? CHECK_PATH : CROSS_PATH} />
              </svg>
            </span>
            <span
              className="text-sm"
              style={{
                color: on ? "var(--text-primary)" : "var(--text-tertiary)",
                textDecoration: on ? "none" : "line-through",
              }}
            >
              {f.label}
            </span>
          </div>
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
    fetch("/api/checkout/config")
      .then((r) => r.json())
      .then((data) => {
        if (!data.ok || !data.plans?.length) throw new Error("No plans available");
        const visible = (data.plans as SubscriptionPlan[]).filter(
          (p) => !HIDDEN_PLAN_IDS.has(p.id),
        );
        if (data.recommendedPlanId) setRecommendedId(data.recommendedPlanId as string);
        setPlans(visible);
        const preselect = initialPlanId
          ? visible.find((p) => p.id === initialPlanId)?.id
          : visible.find(
              (p) => p.id === (data.recommendedPlanId || "prime-diamond-pass-365d"),
            )?.id || visible[0]?.id;
        setSelectedId(preselect || visible[0]?.id || null);
      })
      .catch((err: Error) => setError(err.message || "Failed to load plans"))
      .finally(() => setLoading(false));
  }, [initialPlanId]);

  useEffect(() => {
    load();
  }, [load]);

  if (loading) {
    return (
      <div className="flex flex-col gap-3 pt-2">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-20 w-full rounded-2xl" />
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center gap-4 py-8 text-center">
        <div
          className="w-12 h-12 rounded-2xl flex items-center justify-center border"
          style={{ background: "var(--surface)", borderColor: "var(--border)" }}
        >
          <AlertTriangle
            className="w-5 h-5"
            style={{ color: "var(--error)" }}
            aria-hidden="true"
          />
        </div>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          {error}
        </p>
        <button
          type="button"
          onClick={load}
          className="flex items-center gap-2 min-h-[44px] px-5 rounded-xl text-sm font-semibold text-white focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
          style={{ background: "var(--accent)" }}
        >
          <RefreshCw className="w-4 h-4" aria-hidden="true" />
          Try again
        </button>
      </div>
    );
  }

  const selected = plans.find((p) => p.id === selectedId);
  const selectedTier = selected ? getPlanTier(selected) : "PRIME";

  return (
    <div className="flex flex-col gap-4">
      {/* Hero — one gradient per screen, allowed by design rules */}
      <section
        className="rounded-2xl px-5 py-7"
        style={{
          background:
            "linear-gradient(115deg, var(--night) 0%, var(--accent) 58%, var(--brand-amber) 100%)",
        }}
      >
        <h1
          className="text-2xl uppercase tracking-wide text-white"
          style={{ fontFamily: "var(--font-display)", fontWeight: 400 }}
        >
          Go Prime
        </h1>
        <p className="mt-2 text-sm text-white/90">
          Premium content, Prime channels and private creator calls.
        </p>
      </section>

      {/* Plan radio cards */}
      <div role="radiogroup" aria-label="Choose a plan" className="flex flex-col">
        {plans.map((plan) => {
          const isSelected = plan.id === selectedId;
          const isRec = plan.id === recommendedId;
          const days = plan.duration_days || plan.duration || 30;
          const isYearly = days >= 365 && days < 36500;

          return (
            <button
              key={plan.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              onClick={() => setSelectedId(plan.id)}
              className="flex gap-3 items-center w-full rounded-2xl px-4 py-3.5 text-left focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
              style={{
                background: isSelected ? "var(--surface-raised)" : "var(--surface)",
                border: isSelected
                  ? "2px solid var(--accent)"
                  : "1px solid var(--border)",
                margin: isSelected ? "5px 0" : "6px 0",
              }}
            >
              {/* Radio dot */}
              <span
                className="flex-shrink-0 w-[22px] h-[22px] rounded-full flex items-center justify-center"
                style={{
                  border: `2px solid ${isSelected ? "var(--accent)" : "var(--control-border)"}`,
                  boxSizing: "border-box",
                }}
              >
                <span
                  className="w-[10px] h-[10px] rounded-full"
                  style={{ background: isSelected ? "var(--accent)" : "transparent" }}
                />
              </span>

              {/* Name + tag + desc */}
              <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                <span className="flex items-center gap-2 flex-wrap">
                  <span
                    className="text-[17px] font-semibold leading-6"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {plan.display_name || plan.name}
                  </span>
                  {isRec && (
                    <span
                      className="px-2 py-0.5 rounded-lg text-[12px] font-semibold leading-4 text-white"
                      style={{ background: "var(--accent)" }}
                    >
                      Most popular
                    </span>
                  )}
                  {isYearly && !isRec && (
                    <span
                      className="px-2 py-0.5 rounded-lg text-[12px] font-semibold leading-4"
                      style={{
                        background: "rgba(52,199,89,0.14)",
                        color: "var(--success)",
                      }}
                    >
                      Save vs monthly
                    </span>
                  )}
                </span>
                <span
                  className="text-[13px] leading-[18px]"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  {durationLabel(days)}
                </span>
              </span>

              {/* Price */}
              <span className="flex-shrink-0 flex flex-col items-end">
                <span
                  className="text-[17px] leading-6 font-bold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {fmt(plan.price)}
                </span>
                <span
                  className="text-[12px] leading-4 font-medium"
                  style={{ color: "var(--text-tertiary)" }}
                >
                  USD
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {/* Includes */}
      {selected && <PlanFeatures tier={selectedTier} />}

      {/* CTA */}
      {selected && (
        <button
          type="button"
          onClick={() => onSelect(selected)}
          className="h-12 rounded-xl text-base font-semibold text-white focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
          style={{ background: "var(--accent)" }}
        >
          Continue · {fmt(selected.price)}
        </button>
      )}
    </div>
  );
}

// ── Step 2: Account (headless email OTP) ──────────────────────────────────────

interface AccountStepProps {
  onDone: () => void;
  onEmailCapture: (email: string) => void;
}

function AccountStep({ onDone, onEmailCapture }: AccountStepProps) {
  const { ready, authenticated, user } = usePrivy();
  const { sendCode, loginWithCode, state } = useLoginWithEmail();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!ready || !authenticated) return;
    const emailAccount = user?.linkedAccounts?.find(
      (a): a is { type: "email"; address: string } & typeof a => a.type === "email",
    );
    if (emailAccount?.address) onEmailCapture(emailAccount.address);
    onDone();
  }, [ready, authenticated]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    emailInputRef.current?.focus();
  }, []);

  const isSending = state.status === "sending-code";
  const isSubmitting = state.status === "submitting-code";
  const needsCode =
    state.status === "awaiting-code-input" || state.status === "submitting-code";

  const handleSendCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setLocalError("Please enter a valid email address.");
      return;
    }
    onEmailCapture(email);
    try {
      await sendCode({ email });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes("already_authenticated") ||
        msg.includes("already authenticated")
      ) {
        onDone();
      } else {
        setLocalError("Could not send code. Please try again.");
      }
    }
  };

  const handleSubmitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (code.length < 4) return;
    setLocalError(null);
    try {
      await loginWithCode({ code });
      // authenticated useEffect handles onDone()
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("already_authenticated")) {
        onDone();
      } else if (msg.includes("invalid") || msg.includes("expired")) {
        setLocalError("Invalid or expired code. Try again.");
        setCode("");
      } else {
        setLocalError("Verification failed. Please try again.");
      }
    }
  };

  if (!ready) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="text-center">
        <div
          className="w-12 h-12 rounded-xl flex items-center justify-center mx-auto mb-3 border"
          style={{ background: "var(--surface)", borderColor: "var(--border)" }}
        >
          <Mail
            className="w-5 h-5"
            style={{ color: "var(--accent)" }}
            aria-hidden="true"
          />
        </div>
        <h2
          className="text-xl font-bold mb-1"
          style={{ color: "var(--text-primary)" }}
        >
          {needsCode ? "Check your email" : "Your email"}
        </h2>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          {needsCode
            ? `We sent a 6-digit code to ${email}`
            : "We'll send your access confirmation here"}
        </p>
      </div>

      {!needsCode ? (
        <form onSubmit={handleSendCode} className="flex flex-col gap-3" noValidate>
          <input
            ref={emailInputRef}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            autoComplete="email"
            required
            className="w-full h-11 px-3 rounded-xl text-sm focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
            style={{
              background: "var(--surface)",
              border: "1px solid var(--control-border)",
              color: "var(--text-primary)",
            }}
            aria-label="Email address"
          />
          {localError && (
            <div
              className="flex items-start gap-2 text-xs"
              style={{ color: "var(--error)" }}
              role="alert"
            >
              <AlertTriangle
                className="w-3.5 h-3.5 mt-0.5 flex-shrink-0"
                aria-hidden="true"
              />
              <span>{localError}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={isSending || !email}
            className="h-12 rounded-xl font-semibold text-sm text-white disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
            style={{ background: "var(--accent)" }}
          >
            {isSending ? (
              <span className="flex items-center justify-center gap-2">
                <div
                  className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"
                  aria-hidden="true"
                />
                Sending code…
              </span>
            ) : (
              "Continue"
            )}
          </button>
        </form>
      ) : (
        <form onSubmit={handleSubmitCode} className="flex flex-col gap-3" noValidate>
          <input
            type="text"
            inputMode="numeric"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            placeholder="000000"
            autoFocus
            autoComplete="one-time-code"
            className="w-full h-14 px-4 rounded-xl text-center text-2xl font-bold tracking-widest focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
            style={{
              background: "var(--surface)",
              border: "1px solid var(--control-border)",
              color: "var(--text-primary)",
            }}
            aria-label="Verification code"
          />
          {localError && (
            <div
              className="flex items-start gap-2 text-xs"
              style={{ color: "var(--error)" }}
              role="alert"
            >
              <AlertTriangle
                className="w-3.5 h-3.5 mt-0.5 flex-shrink-0"
                aria-hidden="true"
              />
              <span>{localError}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={isSubmitting || code.length < 4}
            className="h-12 rounded-xl font-semibold text-sm text-white disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
            style={{ background: "var(--accent)" }}
          >
            {isSubmitting ? (
              <span className="flex items-center justify-center gap-2">
                <div
                  className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"
                  aria-hidden="true"
                />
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
            className="text-center text-xs focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
            style={{ color: "var(--text-secondary)" }}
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
  plan: SubscriptionPlan;
  email: string;
  receiverAddress: string;
  onBack: () => void;
  onSuccess: () => void;
}

function PayStep({ plan, email, receiverAddress, onBack, onSuccess }: PayStepProps) {
  const { user, getAccessToken } = usePrivy();
  const { depositFunds } = useDepositFunds();
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const gross = grossPrice(plan.price);
  const days = plan.duration_days || plan.duration || 30;

  const handlePay = async () => {
    if (paying) return;
    setPaying(true);
    setError(null);
    try {
      const result = await depositFunds({
        destination: {
          wallet: receiverAddress,
          asset: "usdc",
          chain: "base",
        },
        fiat: {
          environment: "production",
          defaultAmount: gross.toFixed(2),
          preferredProvider: "meld",
          source: { defaultAsset: "usd" },
        },
      });
      if (
        result.method === "fiat" &&
        (result.status === "submitted" || result.status === "confirmed")
      ) {
        const token = await getAccessToken();
        await verifyCheckout(
          { planId: plan.id, privyUserId: user!.id, email: email || undefined },
          token,
        );
        onSuccess();
      }
    } catch (err: unknown) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      if (
        msg.includes("cancel") ||
        msg.includes("exit") ||
        msg.includes("closed") ||
        msg.includes("user_exited") ||
        msg.includes("user closed")
      ) {
        setError(null);
      } else {
        setError(
          err instanceof Error
            ? err.message
            : "Payment could not be completed. Please try again.",
        );
      }
    } finally {
      setPaying(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Order summary */}
      <section
        className="rounded-2xl border flex flex-col gap-2.5 p-5"
        style={{ background: "var(--surface)", borderColor: "var(--border)" }}
      >
        <div className="flex items-baseline justify-between">
          <span
            className="text-[17px] font-semibold"
            style={{ color: "var(--text-primary)" }}
          >
            {plan.display_name || plan.name}
          </span>
          <button
            type="button"
            onClick={onBack}
            className="text-[13px] min-h-[44px] px-2 focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
            style={{ color: "var(--text-secondary)" }}
          >
            Change
          </button>
        </div>
        <div
          className="flex justify-between text-[13px]"
          style={{ color: "var(--text-secondary)" }}
        >
          <span>{renewLabel(days)}</span>
          <span>{durationLabel(days)}</span>
        </div>
        <div className="h-px" style={{ background: "var(--border)" }} />
        <div className="flex items-baseline justify-between">
          <span
            className="text-sm font-medium"
            style={{ color: "var(--text-primary)" }}
          >
            Total today
          </span>
          <span
            className="text-[22px] leading-7 font-bold"
            style={{ color: "var(--text-primary)" }}
          >
            {fmt(gross)}
          </span>
        </div>
      </section>

      {/* Payment method — Wallet (Privy) only */}
      <div>
        <h2
          className="text-[12px] font-semibold uppercase tracking-widest mb-2.5"
          style={{ color: "var(--text-tertiary)" }}
        >
          Payment method
        </h2>
        <div
          className="flex gap-3 items-center rounded-2xl px-4 py-3"
          style={{
            background: "var(--surface-raised)",
            border: "2px solid var(--accent)",
          }}
        >
          <span
            className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 border"
            style={{ background: "var(--surface)", borderColor: "var(--border)" }}
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              style={{ color: "var(--text-primary)" }}
            >
              <path d="M3 7h15a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7zm0 0l12-3v3m2 6h.01" />
            </svg>
          </span>
          <span className="flex-1 min-w-0">
            <span className="flex items-center gap-2">
              <span
                className="text-sm font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                Wallet
              </span>
              <span
                className="px-1.5 py-0.5 rounded-lg text-[11px] font-medium border"
                style={{
                  borderColor: "var(--control-border)",
                  color: "var(--text-secondary)",
                }}
              >
                Recommended
              </span>
            </span>
            <span className="text-[13px]" style={{ color: "var(--text-tertiary)" }}>
              USDC on Base network
            </span>
          </span>
          {/* Pre-selected radio dot */}
          <span
            className="flex-shrink-0 w-[22px] h-[22px] rounded-full flex items-center justify-center"
            style={{ border: "2px solid var(--accent)", boxSizing: "border-box" }}
          >
            <span
              className="w-[10px] h-[10px] rounded-full"
              style={{ background: "var(--accent)" }}
            />
          </span>
        </div>
      </div>

      {/* Error */}
      {error && (
        <div
          className="flex items-start gap-3 p-4 rounded-xl border"
          style={{
            background: "rgba(255,69,58,0.08)",
            borderColor: "rgba(255,69,58,0.25)",
          }}
          role="alert"
        >
          <AlertTriangle
            className="w-4 h-4 flex-shrink-0 mt-0.5"
            style={{ color: "var(--error)" }}
            aria-hidden="true"
          />
          <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
            {error}
          </p>
        </div>
      )}

      {/* CTA */}
      <button
        type="button"
        onClick={handlePay}
        disabled={paying}
        className="h-12 rounded-xl font-semibold text-base text-white disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
        style={{ background: "var(--accent)" }}
        aria-label={`Pay ${fmt(gross)}`}
      >
        {paying ? (
          <>
            <div
              className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"
              aria-hidden="true"
            />
            Processing…
          </>
        ) : (
          <>
            <Shield className="w-4 h-4" aria-hidden="true" />
            Pay {fmt(gross)} with Wallet
          </>
        )}
      </button>

      <p
        className="flex items-center justify-center gap-1.5 text-center text-[11px]"
        style={{ color: "var(--text-tertiary)" }}
      >
        <Lock className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
        Secured by Meld · Privy
      </p>
    </div>
  );
}

// ── Step 4: Success ────────────────────────────────────────────────────────────

function SuccessStep({ plan }: { plan: SubscriptionPlan }) {
  return (
    <div className="text-center flex flex-col gap-6 py-4 items-center">
      <div
        className="w-20 h-20 rounded-full flex items-center justify-center border-2"
        style={{
          borderColor: "var(--success)",
          background: "rgba(52,199,89,0.10)",
        }}
      >
        <CheckCircle
          className="w-9 h-9"
          style={{ color: "var(--success)" }}
          aria-hidden="true"
        />
      </div>
      <div>
        <h2
          className="text-2xl font-bold mb-1"
          style={{ color: "var(--text-primary)" }}
        >
          You're in!
        </h2>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          {plan.display_name || plan.name} is now active on your account.
        </p>
      </div>
      <a
        href="/"
        className="w-full h-12 rounded-xl font-semibold text-sm text-white flex items-center justify-center focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
        style={{ background: "var(--accent)" }}
        aria-label="Go to PNPtv home"
      >
        Start watching →
      </a>
    </div>
  );
}

// ── Inner checkout shell ──────────────────────────────────────────────────────

function CheckoutInner() {
  const params = new URLSearchParams(
    typeof window !== "undefined" ? window.location.search : "",
  );
  const initialPlanId = params.get("plan");

  const [step, setStep] = useState<CheckoutStep>("plan");
  const [selectedPlan, setSelectedPlan] = useState<SubscriptionPlan | null>(null);
  const [email, setEmail] = useState("");
  const [receiverAddress, setReceiverAddress] = useState<string>(DEFAULT_RECEIVER);

  useEffect(() => {
    fetch("/api/checkout/config")
      .then((r) => r.json())
      .then((data) => {
        if (data?.receiverAddress) setReceiverAddress(data.receiverAddress as string);
      })
      .catch(() => {
        /* keep default */
      });
  }, []);

  const handlePlanSelect = useCallback((plan: SubscriptionPlan) => {
    setSelectedPlan(plan);
    setStep("account");
  }, []);

  return (
    <div
      className="min-h-dvh w-full overflow-y-auto flex flex-col items-center py-6 px-4 pb-10"
      style={{ background: "var(--background)" }}
    >
      <Helmet>
        <title>Checkout — PNPtv!</title>
        <meta name="robots" content="noindex,nofollow" />
      </Helmet>

      {/* Logo */}
      <div className="mb-5 flex flex-col items-center gap-1">
        <a
          href="/"
          className="flex items-center gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-[#FF4DA6]"
          aria-label="Back to PNPtv home"
        >
          <img
            src="/logo.png"
            alt="PNPtv!"
            className="h-8 w-auto"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.display = "none";
            }}
          />
          <span
            className="text-xl font-black"
            style={{ fontFamily: "var(--font-display)", color: "var(--text-primary)" }}
          >
            PNPtv!
          </span>
        </a>
        <p
          className="text-xs flex items-center gap-1"
          style={{ color: "var(--text-secondary)" }}
        >
          <Lock className="w-3 h-3" aria-hidden="true" />
          Secure checkout
        </p>
      </div>

      {/* Card container — flat: border only, no shadow */}
      <div
        className="w-full max-w-md rounded-2xl overflow-hidden"
        style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
      >
        {/* Card header */}
        <div
          className="px-4 pt-4 pb-3 sm:px-6 sm:pt-5 sm:pb-4"
          style={{ borderBottom: "1px solid var(--border)" }}
        >
          <StepIndicator current={step} />
        </div>

        {/* Card body */}
        <div className="p-4 sm:p-6">
          {step === "plan" && (
            <PlanStep initialPlanId={initialPlanId} onSelect={handlePlanSelect} />
          )}
          {step === "account" && (
            <AccountStep onDone={() => setStep("pay")} onEmailCapture={setEmail} />
          )}
          {step === "pay" && selectedPlan && (
            <PayStep
              plan={selectedPlan}
              email={email}
              receiverAddress={receiverAddress}
              onBack={() => setStep("plan")}
              onSuccess={() => setStep("success")}
            />
          )}
          {step === "success" && selectedPlan && <SuccessStep plan={selectedPlan} />}
        </div>
      </div>

      {/* Footer */}
      <p
        className="mt-6 text-center text-[11px] leading-relaxed"
        style={{ color: "var(--text-tertiary)" }}
      >
        <a
          href="/terms"
          className="underline decoration-dotted"
          target="_blank"
          rel="noopener noreferrer"
        >
          Terms
        </a>
        {" · "}
        <a
          href="/privacy"
          className="underline decoration-dotted"
          target="_blank"
          rel="noopener noreferrer"
        >
          Privacy
        </a>
      </p>
    </div>
  );
}

// ── Public export — wraps with its own PrivyProvider ─────────────────────────

export default function Checkout() {
  const appId = import.meta.env.VITE_PRIVY_CHECKOUT_APP_ID as string;
  const clientId = import.meta.env.VITE_PRIVY_CHECKOUT_CLIENT_DESKTOP as string | undefined;

  if (!appId) {
    return (
      <div
        className="min-h-dvh flex items-center justify-center p-6 text-center"
        style={{ background: "var(--background)" }}
      >
        <div>
          <p className="font-semibold mb-2" style={{ color: "var(--text-primary)" }}>
            Checkout unavailable
          </p>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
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
            primary: ["email"],
          },
          embeddedWallets: { ethereum: { createOnLogin: "off" } },
          appearance: {
            theme: "dark",
            accentColor: "#D4007A",
            logo: "/logo.png",
          },
        }}
      >
        <CheckoutInner />
      </PrivyProvider>
    </HelmetProvider>
  );
}
