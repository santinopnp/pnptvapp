import { useEffect, useRef, useState } from "react";
import { loadStripeOnramp } from "@stripe/crypto";
import { Modal } from "@/components/Modal";
import { AlertTriangle, CheckCircle } from "lucide-react";

/**
 * Embedded Stripe Crypto On-ramp modal.
 *
 * Mounts the Stripe-hosted on-ramp UI inside a modal instead of redirecting
 * the browser to crypto.link.com. The user stays on /checkout; we watch the
 * onramp_session_updated events to know when settlement has happened.
 *
 * The parent passes a clientSecret produced by POST /api/checkout/stripe/
 * onramp-session. The backend ONLY returns a clientSecret once Stripe has
 * confirmed the wallet_address + destination_currency locks took effect —
 * if the account's on-ramp approval is still pending, this modal will never
 * open (createOnrampSession returns `lock_not_available`).
 */

const PUBLISHABLE_KEY =
  (import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY as string | undefined) || "";

type OnrampStatus =
  | "initializing"
  | "mounted"
  | "quote_created"
  | "payment_submitted"
  | "fulfilled"
  | "rejected"
  | "error";

export interface StripeOnrampModalProps {
  open: boolean;
  clientSecret: string | null;
  amountUsd: number;
  onClose: () => void;
  onFulfilled: () => void;
}

/**
 * Narrow local type — the `@stripe/crypto` SDK's own types are detailed
 * (OnrampSession + event maps), but we only touch a tiny subset here.
 */
type MountedSession = {
  mount: (el: string | HTMLElement) => MountedSession;
  addEventListener: (type: string, cb: (e: unknown) => void) => MountedSession;
};

export function StripeOnrampModal({
  open,
  clientSecret,
  amountUsd,
  onClose,
  onFulfilled,
}: StripeOnrampModalProps) {
  const [status, setStatus] = useState<OnrampStatus>("initializing");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<MountedSession | null>(null);

  useEffect(() => {
    if (!open || !clientSecret) return;
    if (!PUBLISHABLE_KEY) {
      setStatus("error");
      setErrorMsg("Stripe is not configured on this environment.");
      return;
    }
    let cancelled = false;
    setStatus("initializing");
    setErrorMsg(null);

    (async () => {
      try {
        const onramp = await loadStripeOnramp(PUBLISHABLE_KEY);
        if (!onramp || cancelled || !mountRef.current) return;

        const session = onramp.createSession({
          clientSecret,
          appearance: { theme: "dark" },
        }) as unknown as MountedSession;

        session.mount(mountRef.current);
        sessionRef.current = session;

        session.addEventListener("onramp_ui_loaded", () => {
          if (!cancelled) setStatus("mounted");
        });
        session.addEventListener("onramp_session_updated", (e: unknown) => {
          if (cancelled) return;
          const payload = (e as { payload?: { session?: { status?: string } } })?.payload;
          const stripeStatus = payload?.session?.status || "";
          if (stripeStatus === "quote_created") setStatus("quote_created");
          else if (stripeStatus === "payment_submitted") setStatus("payment_submitted");
          else if (stripeStatus === "fulfillment_complete" || stripeStatus === "complete") {
            setStatus("fulfilled");
            onFulfilled();
          } else if (stripeStatus === "fulfillment_processing") {
            setStatus("payment_submitted");
          } else if (stripeStatus === "rejected") {
            setStatus("rejected");
          }
        });
      } catch (err) {
        if (cancelled) return;
        setStatus("error");
        setErrorMsg(err instanceof Error ? err.message : "Could not load Stripe.");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, clientSecret, onFulfilled]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      ariaLabel="Buy USDC with card"
      panelClassName="w-full max-w-md rounded-3xl overflow-hidden"
    >
      <div
        className="p-4 space-y-3"
        style={{
          background: "var(--pnp-surface, #1e1e1e)",
          border: "1px solid var(--pnp-border, #2a2a2a)",
          minHeight: "500px",
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-white">Pay with card · alt</h2>
            <p className="text-[11px] mt-0.5" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
              Buy ${amountUsd.toFixed(2)} USDC on Base · funds go straight to PNPtv
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="text-white/60 hover:text-white text-lg shrink-0"
          >
            ×
          </button>
        </div>

        {status === "fulfilled" && (
          <div
            className="rounded-xl px-3 py-2 text-[12px] flex items-center gap-2"
            style={{ background: "rgba(52,199,89,0.12)", border: "1px solid rgba(52,199,89,0.3)", color: "#86EFAC" }}
          >
            <CheckCircle className="w-4 h-4 shrink-0" aria-hidden />
            <span>Payment received — crediting your account on-chain settlement.</span>
          </div>
        )}

        {status === "error" && errorMsg && (
          <div
            className="rounded-xl px-3 py-2 text-[12px] flex items-start gap-2"
            style={{ background: "rgba(255,69,58,0.10)", border: "1px solid rgba(255,69,58,0.3)", color: "#FFB4A8" }}
            role="alert"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden />
            <span>{errorMsg}</span>
          </div>
        )}

        {status === "initializing" && (
          <div className="flex items-center justify-center gap-2 py-6 text-xs" style={{ color: "var(--pnp-text-secondary, #8E8E93)" }}>
            <div className="w-3 h-3 border-2 border-white/40 border-t-transparent rounded-full animate-spin" aria-hidden="true" />
            Loading payment widget…
          </div>
        )}

        <div ref={mountRef} className="min-h-[420px]" />
      </div>
    </Modal>
  );
}
