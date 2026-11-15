import React, { useState, useEffect, useCallback } from "react";
import { Helmet, HelmetProvider } from "react-helmet-async";
import {
  PrivyProvider,
  usePrivy,
  useDepositFunds,
} from "@privy-io/react-auth";
import { base } from "viem/chains";
import { AlertTriangle, CheckCircle, ArrowLeft, Shield, Lock } from "lucide-react";
import { shouldUseMeld, markStripeRateLimited } from "@/lib/browserEnv";
import { grossUpForOnramp } from "@/components/payments/PayInWalletChips";
import { CryptoInfoModal, hasSeenCryptoModal, markCryptoModalSeen } from "@/components/payments/CryptoInfoModal";
import { ManualWalletModal } from "@/components/payments/ManualWalletModal";

// ── Constants ─────────────────────────────────────────────────────────────────

const PRESET_AMOUNTS = [5, 10, 25, 50, 100] as const;
const USDC_BASE_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function fmt(amount: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount);
}

// ── Config types ──────────────────────────────────────────────────────────────

interface DonateConfig {
  appId: string;
  clientId?: string;
  policyId?: string;
  receiverAddress: string;
  presets: number[];
  minAmount: number;
  maxAmount: number;
}

// ── Inner donate component — must be a child of PrivyProvider ─────────────────

type DonateStep = "amount" | "pay" | "success";

interface DonateInnerProps {
  config: DonateConfig;
  donatedAmount: number;
  setDonatedAmount: (n: number) => void;
  step: DonateStep;
  setStep: (s: DonateStep) => void;
}

function DonateInner({ config, donatedAmount, setDonatedAmount, step, setStep }: DonateInnerProps) {
  const { user: privyUser, getAccessToken } = usePrivy();
  const { depositFunds } = useDepositFunds();
  const [sessionUser, setSessionUser] = useState<{ id?: string; firstName?: string; username?: string } | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);

  useEffect(() => {
    fetch("/api/me", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.authenticated && d?.user) { setSessionUser(d.user); setIsAuthenticated(true); }
      })
      .catch(() => {})
      .finally(() => setAuthLoading(false));
  }, []);

  const [selectedPreset, setSelectedPreset] = useState<number | null>(25);
  const [customAmount, setCustomAmount] = useState<string>("");
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);
  const [showCryptoModal, setShowCryptoModal] = useState(false);
  const [showManualWallet, setShowManualWallet] = useState(false);

  // Derived: which amount is actually selected
  const resolvedAmount = customAmount.trim()
    ? Math.max(config.minAmount, Math.min(config.maxAmount, parseFloat(customAmount) || config.minAmount))
    : selectedPreset ?? 25;

  const isUserCancel = (err: unknown): boolean => {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    return msg.includes("cancel") || msg.includes("exit") || msg.includes("closed") ||
      msg.includes("user_exited") || msg.includes("user closed");
  };

  const tryPay = useCallback(
    async (provider: "stripe" | "meld", gross: number) => {
      const geoCountry = (() => { try { return sessionStorage.getItem("pnptv_geo_country"); } catch { return null; } })();
      const localCurrency = geoCountry ? ({ CO: "cop", MX: "mxn", BR: "brl", AR: "ars", CL: "clp" } as Record<string, string>)[geoCountry.toUpperCase()] : undefined;
      const defaultAsset = (provider === "meld" && localCurrency) ? localCurrency : "usd";
      return await depositFunds({
        destination: { wallet: config.receiverAddress as `0x${string}`, asset: "usdc", chain: "base" },
        fiat: {
          environment: "production",
          defaultAmount: String(gross),
          preferredProvider: provider,
          source: { defaultAsset: defaultAsset as "usd" | "cop" | "mxn" | "brl" | "ars" | "clp" },
        },
        crypto: {
          source: { mode: "all" },
          slippageBps: 50,
          depositAddressStrategy: "prefer_destination",
        },
      });
    },
    [depositFunds, config.receiverAddress],
  );

  const handleDonate = useCallback(async () => {
    if (paying) return;
    setPaying(true);
    setPayError(null);

    const amount = resolvedAmount;
    const gross = Number(grossUpForOnramp(amount));

    try {
      const useMeld = shouldUseMeld();
      let result;

      if (useMeld) {
        result = await tryPay("meld", gross);
      } else {
        try {
          result = await tryPay("stripe", gross);
        } catch (stripeErr) {
          if (isUserCancel(stripeErr)) throw stripeErr;
          const msg = (stripeErr instanceof Error ? stripeErr.message : String(stripeErr)).toLowerCase();
          if (msg.includes("rate") || msg.includes("too many")) markStripeRateLimited();
          result = await tryPay("meld", gross);
        }
      }

      if (result.method === "fiat" && (result.status === "confirmed" || result.status === "submitted")) {
        // Verify with backend — fire and forget; success screen shows regardless
        try {
          const token = await getAccessToken();
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (token) headers["Authorization"] = `Bearer ${token}`;
          await fetch("/api/donate/verify", {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify({
              amount,
              txHash: (result as any).txHash || null,
              privyUserId: privyUser?.id || null,
            }),
          });
        } catch {
          // Verification failure is non-fatal for UX — backend webhook will reconcile
        }
        setDonatedAmount(amount);
        setStep("success");
      }
    } catch (err: unknown) {
      if (!isUserCancel(err)) {
        setPayError(
          err instanceof Error ? err.message : "Payment could not be completed. Please try again.",
        );
      }
    } finally {
      setPaying(false);
    }
  }, [paying, resolvedAmount, tryPay, getAccessToken, privyUser, setDonatedAmount, setStep]);

  // ── Loading state ──────────────────────────────────────────────────────────
  if (authLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="w-5 h-5 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" aria-hidden="true" />
      </div>
    );
  }

  // ── Unauthenticated ────────────────────────────────────────────────────────
  if (!isAuthenticated) {
    return (
      <div className="text-center space-y-4 py-8">
        <div
          className="w-14 h-14 rounded-full flex items-center justify-center mx-auto"
          style={{ background: "rgba(245,158,11,0.12)", border: "1px solid rgba(245,158,11,0.3)" }}
        >
          <span className="text-2xl" role="img" aria-label="Microphone">🎙️</span>
        </div>
        <div>
          <h3 className="text-base font-bold text-pnp-textPrimary">Sign in to donate</h3>
          <p className="text-sm text-pnp-textSecondary mt-1">
            You need an account to support the Main Stage.
          </p>
        </div>
        <a
          href="/login"
          className="inline-flex items-center justify-center h-11 px-6 rounded-xl font-bold text-sm text-white transition-all active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
          style={{
            background: "linear-gradient(135deg, #F59E0B, #D97706)",
            boxShadow: "0 4px 20px rgba(245,158,11,0.3)",
          }}
        >
          Sign in
        </a>
      </div>
    );
  }

  // ── Step 1: Amount selection ───────────────────────────────────────────────
  if (step === "amount") {
    const gross = Number(grossUpForOnramp(resolvedAmount));
    const fee = +(gross - resolvedAmount).toFixed(2);

    return (
      <div className="space-y-6">
        {/* Greeting */}
        {sessionUser?.firstName || sessionUser?.username && (
          <p className="text-sm text-pnp-textSecondary">
            Hi, <span className="font-semibold text-pnp-textPrimary">{sessionUser.firstName || sessionUser.username}</span>
          </p>
        )}

        {/* Preset grid */}
        <div>
          <p className="text-xs font-semibold text-pnp-textSecondary uppercase tracking-wider mb-2">
            Choose an amount
          </p>
          <div className="grid grid-cols-5 gap-2">
            {(config.presets.length > 0 ? config.presets : [...PRESET_AMOUNTS]).map((amount) => {
              const isActive = selectedPreset === amount && !customAmount.trim();
              return (
                <button
                  key={amount}
                  type="button"
                  onClick={() => {
                    setSelectedPreset(amount);
                    setCustomAmount("");
                  }}
                  className={[
                    "h-12 rounded-xl text-sm font-bold transition-all active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500",
                    isActive
                      ? "border-2 border-amber-500 bg-amber-500/15 text-amber-400"
                      : "border border-white/10 bg-pnp-surface text-pnp-textPrimary hover:border-amber-500/40 hover:bg-amber-500/5",
                  ].join(" ")}
                  aria-pressed={isActive}
                >
                  ${amount}
                </button>
              );
            })}
          </div>
        </div>

        {/* Custom amount */}
        <div>
          <label
            htmlFor="donate-custom-amount"
            className="block text-xs font-semibold text-pnp-textSecondary uppercase tracking-wider mb-2"
          >
            Or enter a custom amount
          </label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-pnp-textSecondary text-sm font-bold">
              $
            </span>
            <input
              id="donate-custom-amount"
              type="number"
              min={config.minAmount}
              max={config.maxAmount}
              step="1"
              value={customAmount}
              onChange={(e) => {
                setCustomAmount(e.target.value);
                if (e.target.value.trim()) setSelectedPreset(null);
              }}
              placeholder="0"
              className="w-full h-12 pl-7 pr-4 rounded-xl border border-pnp-controlBorder text-pnp-textPrimary text-sm bg-pnp-surface placeholder:text-pnp-textSecondary/40 focus:outline-none focus:ring-2 focus:ring-amber-500 transition-all"
              aria-label="Custom donation amount in USD"
            />
          </div>
          {customAmount.trim() && (parseFloat(customAmount) < config.minAmount || parseFloat(customAmount) > config.maxAmount) && (
            <p className="mt-1 text-xs text-pnp-error" role="alert">
              Amount must be between {fmt(config.minAmount)} and {fmt(config.maxAmount)}.
            </p>
          )}
        </div>

        {/* Fee disclosure */}
        <div
          className="rounded-xl px-4 py-3 text-xs text-pnp-textSecondary space-y-1"
          style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.06)" }}
        >
          <div className="flex justify-between">
            <span>Donation</span>
            <span className="text-pnp-textPrimary font-medium">{fmt(resolvedAmount)}</span>
          </div>
          <div className="flex justify-between">
            <span>Card processing</span>
            <span>{fmt(fee)}</span>
          </div>
          <div
            className="flex justify-between font-semibold border-t pt-1"
            style={{ borderColor: "rgba(255,255,255,0.06)" }}
          >
            <span className="text-pnp-textPrimary">Total</span>
            <span className="text-pnp-textPrimary">{fmt(gross)}</span>
          </div>
        </div>

        {/* CTA */}
        <button
          type="button"
          onClick={() => { setDonatedAmount(resolvedAmount); setStep("pay"); }}
          disabled={
            resolvedAmount < config.minAmount || resolvedAmount > config.maxAmount
          }
          className="w-full h-12 rounded-xl font-bold text-base text-white transition-all duration-150 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-amber-500"
          style={{
            background: "linear-gradient(135deg, #F59E0B, #D97706)",
            boxShadow: "0 4px 20px rgba(245,158,11,0.3)",
          }}
        >
          Donate {fmt(resolvedAmount)} with Crypto
        </button>
      </div>
    );
  }

  // ── Step 2: Pay ────────────────────────────────────────────────────────────
  if (step === "pay") {
    const gross = Number(grossUpForOnramp(donatedAmount));
    if (showCryptoModal) {
      return (
        <CryptoInfoModal
          userEmail={privyUser?.email?.address ?? null}
          onConfirm={() => { markCryptoModalSeen(); setShowCryptoModal(false); handleDonate(); }}
          onClose={() => setShowCryptoModal(false)}
        />
      );
    }
    const fee = +(gross - donatedAmount).toFixed(2);

    return (
      <div className="space-y-5">
        <h2 className="text-lg font-bold text-pnp-textPrimary">Confirm your donation</h2>

        {/* Order summary */}
        <div
          className="rounded-xl border overflow-hidden"
          style={{ borderColor: "rgba(245,158,11,0.2)" }}
        >
          <div className="p-4" style={{ background: "rgba(245,158,11,0.05)" }}>
            <p className="font-semibold text-pnp-textPrimary text-sm">Main Stage Donation</p>
            <p className="text-xs text-pnp-textSecondary mt-0.5">
              Goes directly to keeping the stage live for the community.
            </p>
          </div>
          <div
            className="px-4 pt-3 pb-1 flex items-center justify-between border-t"
            style={{ borderColor: "rgba(255,255,255,0.06)" }}
          >
            <span className="text-xs text-pnp-textSecondary">Amount</span>
            <span className="text-xs text-pnp-textPrimary">{fmt(donatedAmount)}</span>
          </div>
          <div className="px-4 pb-3 flex items-center justify-between">
            <span className="text-xs text-pnp-textSecondary">Includes card processing</span>
            <span className="text-xs text-pnp-textSecondary">{fmt(fee)}</span>
          </div>
          <div
            className="px-4 py-3 flex items-center justify-between border-t"
            style={{ borderColor: "rgba(255,255,255,0.06)", background: "rgba(245,158,11,0.04)" }}
          >
            <span className="text-sm font-semibold text-pnp-textPrimary">Total due today</span>
            <span className="text-xl font-black text-pnp-textPrimary">{fmt(gross)}</span>
          </div>
        </div>

        {/* Error */}
        {payError && (
          <div
            className="flex items-start gap-3 p-4 rounded-xl border"
            style={{ background: "rgba(255,69,58,0.08)", borderColor: "rgba(255,69,58,0.25)" }}
            role="alert"
          >
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-pnp-error" aria-hidden="true" />
            <p className="text-sm text-pnp-textSecondary">{payError}</p>
          </div>
        )}

        <div className="space-y-3">
          <button
            type="button"
            onClick={() => {
              if (!hasSeenCryptoModal()) { setShowCryptoModal(true); return; }
              handleDonate();
            }}
            disabled={paying}
            className="w-full h-12 rounded-xl font-bold text-base text-white transition-all duration-150 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-amber-500"
            style={{
              background: "linear-gradient(135deg, #F59E0B, #D97706)",
              boxShadow: "0 4px 20px rgba(245,158,11,0.3)",
            }}
            aria-label={`Pay ${fmt(gross)}`}
          >
            {paying ? (
              <span className="flex items-center justify-center gap-2">
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" aria-hidden="true" />
                Processing...
              </span>
            ) : (
              <span className="flex items-center justify-center gap-2">
                <Shield className="w-4 h-4" aria-hidden="true" />
                Pay {fmt(gross)} with card
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowManualWallet(true)}
            disabled={paying}
            className="w-full h-10 rounded-xl border border-white/10 bg-white/5 hover:bg-white/8 active:scale-[0.98] transition-all duration-150 text-xs font-semibold text-pnp-textSecondary disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none"
            aria-label="Pay with your own crypto wallet"
          >
            Already have USDC? Pay from your wallet →
          </button>

          <button
            type="button"
            onClick={() => {
              setPayError(null);
              setStep("amount");
            }}
            disabled={paying}
            className="w-full min-h-[44px] flex items-center justify-center gap-2 rounded-xl text-sm font-medium text-pnp-textSecondary hover:text-pnp-textPrimary transition-colors disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none"
            aria-label="Go back"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            Go back
          </button>
        </div>

        {showManualWallet && (
          <ManualWalletModal
            mode={{ kind: "donation", amountUsd: donatedAmount }}
            onClose={() => setShowManualWallet(false)}
            s={{
              modalTitle: "Donate with your wallet",
              modalSubtitle: "Already own crypto? Send USDC on Base directly from your wallet. No widget, no card — works even from X's in-app browser.",
              emailLabel: "Your email",
              emailHint: "We'll attach your badge and shout-out to this email.",
              emailPlaceholder: "you@example.com",
              invalidEmail: "Please enter a valid email address.",
              errorGeneric: "Something went wrong. Please try again.",
              continueLabel: "Get payment address",
              continuingLabel: "Preparing…",
              instructionsTitle: "Send exactly",
              instructionsNetwork: "USDC · Base network",
              instructionsAddress: "To this address",
              copy: "Copy address",
              copied: "Copied ✓",
              warning: "⚠️ Only USDC on Base. Any other token or network = funds lost.",
              confirming: "Waiting for your donation…",
              confirmed: "✅ Donation received! Thank you 💙",
              eta: "Auto-confirms within ~2 minutes of settlement.",
              qrHint: "Scan with your wallet app",
              goHome: "Go to PNPtv!",
            }}
          />
        )}

        <p className="flex items-center justify-center gap-1.5 text-center text-[11px] text-pnp-textSecondary/50 leading-relaxed">
          <Lock className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
          Secured by Privy
        </p>
      </div>
    );
  }

  // ── Step 3: Success ────────────────────────────────────────────────────────
  return (
    <div className="text-center space-y-6 py-4">
      {/* Checkmark */}
      <div
        className="w-20 h-20 rounded-full flex items-center justify-center mx-auto"
        style={{
          background: "linear-gradient(135deg, rgba(245,158,11,0.25), rgba(245,158,11,0.08))",
          border: "2px solid rgba(245,158,11,0.5)",
        }}
      >
        <CheckCircle className="w-9 h-9 text-amber-400" aria-hidden="true" />
      </div>

      {/* Thank-you message */}
      <div>
        <h2 className="text-2xl font-black text-pnp-textPrimary mb-1">
          Thank you! You donated {fmt(donatedAmount)} 🖤
        </h2>
        <p className="text-sm text-pnp-textSecondary">
          Your support keeps the Main Stage live for the community.
        </p>
      </div>

      {/* Donor badge — inline render, donor badge type is outside BadgeKey enum */}
      <div className="flex flex-col items-center gap-2">
        <div
          className="w-12 h-12 rounded-full flex items-center justify-center transition-transform hover:scale-110"
          style={{
            background: "linear-gradient(135deg, #78350F, #B45309, #F59E0B)",
            border: "1px solid rgba(245,158,11,0.65)",
            boxShadow: "0 2px 14px rgba(245,158,11,0.45)",
          }}
          aria-label="Main Stage Supporter badge"
        >
          <span style={{ fontSize: 22, lineHeight: 1 }} role="img" aria-hidden="true">🎗️</span>
        </div>
        <p className="text-sm font-semibold text-amber-400">Main Stage Supporter</p>
        <p className="text-xs text-pnp-textSecondary">You've earned the Main Stage Supporter badge!</p>
      </div>

      {/* CTA */}
      <button
        type="button"
        onClick={() => { window.location.href = "/main-stage"; }}
        className="w-full h-12 rounded-xl font-bold text-sm text-white flex items-center justify-center transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-pnp-background focus-visible:ring-amber-500"
        style={{
          background: "linear-gradient(135deg, #F59E0B, #D97706)",
          boxShadow: "0 4px 20px rgba(245,158,11,0.3)",
        }}
      >
        Back to Main Stage
      </button>
    </div>
  );
}

// ── Config loader — wraps the PrivyProvider once config is ready ──────────────

function DonateConfigLoader() {
  const [config, setConfig] = useState<DonateConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configLoading, setConfigLoading] = useState(true);

  // Lifted state so PrivyProvider doesn't remount when step changes
  const [donatedAmount, setDonatedAmount] = useState(25);
  const [step, setStep] = useState<DonateStep>("amount");

  useEffect(() => {
    let cancelled = false;
    fetch("/api/donate/config")
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        if (!data.ok || !data.appId || !data.receiverAddress) {
          throw new Error("Donation is not available right now. Please try again later.");
        }
        setConfig({
          appId: data.appId as string,
          clientId: data.clientId as string | undefined,
          policyId: data.policyId as string | undefined,
          receiverAddress: data.receiverAddress as string,
          presets: Array.isArray(data.presets) ? (data.presets as number[]) : [5, 10, 25, 50, 100],
          minAmount: typeof data.minAmount === "number" ? data.minAmount : 1,
          maxAmount: typeof data.maxAmount === "number" ? data.maxAmount : 10000,
        });
      })
      .catch((err: Error) => {
        if (!cancelled) setConfigError(err.message || "Failed to load donation config.");
      })
      .finally(() => { if (!cancelled) setConfigLoading(false); });
    return () => { cancelled = true; };
  }, []);

  if (configLoading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="w-6 h-6 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" aria-hidden="true" />
      </div>
    );
  }

  if (configError || !config) {
    return (
      <div className="flex flex-col items-center gap-4 py-12 text-center">
        <div
          className="w-12 h-12 rounded-full flex items-center justify-center"
          style={{ background: "rgba(255,69,58,0.12)" }}
        >
          <AlertTriangle className="w-5 h-5 text-pnp-error" aria-hidden="true" />
        </div>
        <p className="text-sm text-pnp-textSecondary">{configError || "Unable to load donation config."}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="text-sm font-semibold underline"
          style={{ color: "#F59E0B" }}
        >
          Try again
        </button>
      </div>
    );
  }

  return (
    <PrivyProvider
      appId={config.appId}
      clientId={config.clientId}
      config={{
        defaultChain: base,
        supportedChains: [base],
        loginMethodsAndOrder: { primary: ["email"] },
        embeddedWallets: { ethereum: { createOnLogin: "off" } },
        appearance: {
          theme: "dark",
          accentColor: "#F59E0B",
          logo: "/logo.png",
        },
      }}
    >
      <DonateInner
        config={config}
        donatedAmount={donatedAmount}
        setDonatedAmount={setDonatedAmount}
        step={step}
        setStep={setStep}
      />
    </PrivyProvider>
  );
}

// ── Public page export ────────────────────────────────────────────────────────

export default function Donate() {
  return (
    <HelmetProvider>
      <div
        className="min-h-dvh w-full overflow-y-auto flex flex-col items-center py-6 px-4 pb-10"
        style={{ background: "#121212" }}
      >
        <Helmet>
          <title>Support the Main Stage — PNPtv!</title>
          <meta name="robots" content="noindex,nofollow" />
        </Helmet>

        {/* Logo */}
        <div className="mb-6 flex flex-col items-center gap-1">
          <a
            href="/"
            className="flex items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 rounded-lg"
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
            <span className="text-xl font-black text-pnp-textPrimary">PNPtv!</span>
          </a>
        </div>

        {/* Card container */}
        <div
          className="w-full max-w-md rounded-2xl overflow-hidden shadow-2xl"
          style={{
            background: "#181818",
            border: "1px solid rgba(42,42,42,1)",
            boxShadow: "0 24px 80px rgba(0,0,0,0.6), 0 0 0 1px rgba(245,158,11,0.06)",
          }}
        >
          {/* Card header */}
          <div
            className="px-4 pt-5 pb-4 sm:px-6"
            style={{
              background: "linear-gradient(180deg, rgba(245,158,11,0.08) 0%, transparent 100%)",
              borderBottom: "1px solid rgba(255,255,255,0.06)",
            }}
          >
            <div className="flex items-center gap-3">
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0"
                style={{
                  background: "linear-gradient(135deg, rgba(245,158,11,0.2), rgba(245,158,11,0.06))",
                  border: "1px solid rgba(245,158,11,0.3)",
                }}
              >
                <span className="text-xl" role="img" aria-label="Microphone">🎙️</span>
              </div>
              <div>
                <h1 className="text-lg font-black text-pnp-textPrimary leading-tight">
                  Support the Main Stage
                </h1>
                <p className="text-xs text-pnp-textSecondary mt-0.5">
                  Your donation goes directly to keeping the stage live for the community.
                </p>
              </div>
            </div>
          </div>

          {/* Card body */}
          <div className="p-4 sm:p-6">
            <DonateConfigLoader />
          </div>
        </div>

        {/* Footer */}
        <p className="mt-6 text-center text-[11px] text-pnp-textSecondary/40 leading-relaxed">
          <a
            href="/terms"
            className="underline decoration-dotted hover:text-pnp-textSecondary/70 transition-colors"
            target="_blank"
            rel="noopener noreferrer"
          >
            Terms
          </a>
          {" · "}
          <a
            href="/privacy"
            className="underline decoration-dotted hover:text-pnp-textSecondary/70 transition-colors"
            target="_blank"
            rel="noopener noreferrer"
          >
            Privacy
          </a>
        </p>
      </div>
    </HelmetProvider>
  );
}
