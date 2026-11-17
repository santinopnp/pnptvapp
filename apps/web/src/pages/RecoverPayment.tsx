import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Mail, RefreshCw } from "lucide-react";
import { getProfile } from "@/lib/api";

interface ClaimResult {
  ok: true;
  claimed: Array<{ id: number; planId: string | null; amountUsd: string | number }>;
  skipped: number;
  reason: string | null;
}

async function postClaim(): Promise<ClaimResult> {
  const res = await fetch("/api/checkout/claim", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export default function RecoverPayment() {
  const [email, setEmail] = useState<string | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [claiming, setClaiming] = useState(false);
  const [result, setResult] = useState<ClaimResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notLoggedIn, setNotLoggedIn] = useState(false);

  useEffect(() => {
    getProfile()
      .then((r) => {
        if (r.profile?.email) setEmail(r.profile.email);
        else setNotLoggedIn(true);
      })
      .catch(() => setNotLoggedIn(true))
      .finally(() => setLoadingProfile(false));
  }, []);

  const handleCheck = async () => {
    if (claiming) return;
    setClaiming(true);
    setError(null);
    setResult(null);
    try {
      const r = await postClaim();
      setResult(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setClaiming(false);
    }
  };

  if (loadingProfile) {
    return (
      <div className="min-h-dvh flex items-center justify-center text-pnp-textSecondary">
        Loading…
      </div>
    );
  }

  if (notLoggedIn) {
    return (
      <div className="min-h-dvh flex items-center justify-center p-6">
        <div className="max-w-md w-full text-center space-y-4">
          <AlertTriangle className="w-10 h-10 mx-auto text-pnp-error" />
          <h1 className="text-2xl font-bold text-pnp-textPrimary">Sign in first</h1>
          <p className="text-sm text-pnp-textSecondary">
            To recover a payment you need to be signed in with the same email you used at checkout.
          </p>
          <Link
            to="/?register=1"
            className="inline-block w-full h-12 leading-[48px] rounded-xl font-bold text-sm text-white"
            style={{ background: "#D4007A" }}
          >
            Sign in →
          </Link>
        </div>
      </div>
    );
  }

  const claimedCount = result?.claimed.length ?? 0;
  const reason = result?.reason;

  return (
    <div className="min-h-dvh px-4 py-10 flex flex-col items-center">
      <div className="max-w-md w-full space-y-6">
        <header className="text-center space-y-2">
          <div
            className="w-12 h-12 mx-auto rounded-xl flex items-center justify-center"
            style={{ background: "rgba(212,0,122,0.12)", border: "1px solid rgba(212,0,122,0.25)" }}
          >
            <Mail className="w-5 h-5" style={{ color: "#D4007A" }} aria-hidden="true" />
          </div>
          <h1 className="text-2xl font-bold text-pnp-textPrimary">Recover a payment</h1>
          <p className="text-sm text-pnp-textSecondary">
            If you paid but didn't get access, we'll search for payments linked to your account email and claim them.
          </p>
        </header>

        <div
          className="rounded-xl px-4 py-3 text-sm"
          style={{ background: "rgba(212,0,122,0.07)", border: "1px solid rgba(212,0,122,0.20)" }}
        >
          <span className="text-pnp-textSecondary">Searching for payments to </span>
          <span className="font-semibold text-pnp-textPrimary">{email}</span>
        </div>

        <button
          type="button"
          onClick={handleCheck}
          disabled={claiming}
          className="w-full h-12 rounded-xl font-bold text-sm text-white flex items-center justify-center gap-2 disabled:opacity-60"
          style={{ background: "#D4007A" }}
        >
          {claiming ? (
            <>
              <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />
              Checking…
            </>
          ) : (
            "Check for missing payments"
          )}
        </button>

        {error && (
          <div
            className="flex items-start gap-3 rounded-xl px-4 py-3 text-sm"
            style={{ background: "rgba(255,69,58,0.08)", border: "1px solid rgba(255,69,58,0.25)" }}
            role="alert"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-pnp-error" aria-hidden="true" />
            <span className="text-pnp-textSecondary">{error}</span>
          </div>
        )}

        {result && claimedCount > 0 && (
          <div
            className="rounded-xl px-4 py-4 text-sm space-y-3"
            style={{ background: "rgba(30,181,122,0.08)", border: "1px solid rgba(30,181,122,0.25)" }}
          >
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-5 h-5" style={{ color: "#1EB57A" }} aria-hidden="true" />
              <p className="font-semibold text-pnp-textPrimary">
                Recovered {claimedCount} payment{claimedCount > 1 ? "s" : ""}
              </p>
            </div>
            <ul className="space-y-1 pl-7 text-xs text-pnp-textSecondary">
              {result.claimed.map((p) => (
                <li key={p.id}>
                  {p.planId ? <span className="font-mono">{p.planId}</span> : "payment"} · ${Number(p.amountUsd).toFixed(2)}
                </li>
              ))}
            </ul>
            <p className="text-xs text-pnp-textSecondary pl-7">
              Your access is active. Open the app to use it.
            </p>
          </div>
        )}

        {result && claimedCount === 0 && !error && (
          <div
            className="rounded-xl px-4 py-4 text-sm space-y-2"
            style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)" }}
          >
            <p className="text-pnp-textPrimary font-medium">No matching payments found</p>
            {reason === "email_unverified" && (
              <p className="text-xs text-pnp-textSecondary">
                Your email isn't verified yet. Confirm it in Settings and try again.
              </p>
            )}
            {reason === "email_mismatch" && (
              <p className="text-xs text-pnp-textSecondary">
                The email on your account doesn't match the one you paid with. Make sure you're signed in with the right account.
              </p>
            )}
            {reason === "no_email_on_account" && (
              <p className="text-xs text-pnp-textSecondary">
                Your account has no email yet. Add one in Settings, then try again.
              </p>
            )}
            {!reason && (
              <p className="text-xs text-pnp-textSecondary">
                We didn't find any unclaimed payments for {email}. If you paid with a different email, sign in with that one — or contact support with your receipt.
              </p>
            )}
          </div>
        )}

        <div className="text-center">
          <Link
            to="/settings"
            className="text-xs text-pnp-textSecondary hover:text-pnp-textPrimary"
          >
            Back to settings
          </Link>
        </div>
      </div>
    </div>
  );
}
