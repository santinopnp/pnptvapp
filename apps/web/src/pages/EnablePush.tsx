import React, { useEffect, useState } from "react";
import { subscribeToPush } from "@/lib/pushNotifications";

type Info = {
  permission: string;
  swSupported: boolean;
  pushSupported: boolean;
  swRegistered: boolean;
  existingSub: boolean | null;
  userAgent: string;
  isStandalone: boolean;
};

type State = "idle" | "asking" | "done" | "blocked" | "error";

function urlBase64ToUint8Array(b64: string) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const base64 = (b64 + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

export default function EnablePush() {
  const [info, setInfo] = useState<Info | null>(null);
  const [state, setState] = useState<State>("idle");
  const [log, setLog] = useState<string[]>([]);

  const addLog = (msg: string) => setLog((l) => [...l, msg]);

  useEffect(() => {
    async function detect() {
      const perm = "Notification" in window ? Notification.permission : "N/A";
      const swOk = "serviceWorker" in navigator;
      const pushOk = "PushManager" in window;
      const isStandalone =
        window.matchMedia?.("(display-mode: standalone)").matches ||
        (navigator as any).standalone === true;

      let swReg = false;
      let hasSub: boolean | null = null;

      if (swOk) {
        try {
          const reg = await navigator.serviceWorker.getRegistration("/");
          swReg = !!reg;
          if (reg && pushOk) {
            const sub = await reg.pushManager.getSubscription();
            hasSub = !!sub;
          }
        } catch (e) {
          addLog("SW check error: " + String(e));
        }
      }

      setInfo({
        permission: perm,
        swSupported: swOk,
        pushSupported: pushOk,
        swRegistered: swReg,
        existingSub: hasSub,
        userAgent: navigator.userAgent.slice(0, 120),
        isStandalone,
      });
    }
    detect();
  }, []);

  const handleEnable = async () => {
    setState("asking");
    addLog("Calling subscribeToPush()...");
    try {
      const result = await subscribeToPush();
      addLog("Result: " + JSON.stringify(result));
      if (result.ok) {
        setState("done");
        addLog("SUCCESS — subscription saved to backend.");
      } else {
        const perm = "Notification" in window ? Notification.permission : "?";
        addLog("Failed. Permission now: " + perm);
        setState(perm === "denied" ? "blocked" : "error");
      }
    } catch (err) {
      addLog("Exception: " + String(err));
      setState("error");
    }
  };

  const bg = "#120d14";
  const card = "rgba(255,255,255,0.04)";
  const border = "rgba(255,255,255,0.08)";

  return (
    <div style={{ minHeight: "100vh", background: bg, padding: "24px 16px", fontFamily: "system-ui, sans-serif", color: "#fff" }}>
      <div style={{ maxWidth: 480, margin: "0 auto" }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, marginBottom: 4 }}>⚡ Enable Push Alerts</h1>
        <p style={{ fontSize: 14, color: "rgba(255,255,255,0.5)", marginBottom: 24 }}>
          pnptv.app — tap the button below to subscribe
        </p>

        {/* Status */}
        {info && (
          <div style={{ background: card, border: `1px solid ${border}`, borderRadius: 12, padding: 16, marginBottom: 20, fontSize: 13 }}>
            <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "6px 12px", alignItems: "center" }}>
              <span style={{ color: "rgba(255,255,255,0.4)" }}>Permission</span>
              <span style={{ color: info.permission === "granted" ? "#4ade80" : info.permission === "denied" ? "#f87171" : "#fbbf24", fontWeight: 600 }}>
                {info.permission}
              </span>
              <span style={{ color: "rgba(255,255,255,0.4)" }}>Push API</span>
              <span style={{ color: info.pushSupported ? "#4ade80" : "#f87171" }}>{info.pushSupported ? "✓ supported" : "✗ not supported"}</span>
              <span style={{ color: "rgba(255,255,255,0.4)" }}>SW</span>
              <span style={{ color: info.swRegistered ? "#4ade80" : "#fbbf24" }}>{info.swRegistered ? "✓ registered" : "not registered yet"}</span>
              <span style={{ color: "rgba(255,255,255,0.4)" }}>Subscription</span>
              <span style={{ color: info.existingSub ? "#4ade80" : "rgba(255,255,255,0.5)" }}>
                {info.existingSub === null ? "N/A" : info.existingSub ? "✓ active" : "none"}
              </span>
              <span style={{ color: "rgba(255,255,255,0.4)" }}>Standalone</span>
              <span>{info.isStandalone ? "yes (PWA)" : "no (browser)"}</span>
            </div>
            <details style={{ marginTop: 10 }}>
              <summary style={{ cursor: "pointer", color: "rgba(255,255,255,0.3)", fontSize: 11 }}>UA</summary>
              <p style={{ fontSize: 10, color: "rgba(255,255,255,0.3)", marginTop: 4, wordBreak: "break-all" }}>{info.userAgent}</p>
            </details>
          </div>
        )}

        {/* CTA */}
        {state === "done" ? (
          <div style={{ background: "rgba(74,222,128,0.1)", border: "1px solid rgba(74,222,128,0.3)", borderRadius: 12, padding: 20, textAlign: "center" }}>
            <div style={{ fontSize: 36, marginBottom: 8 }}>✅</div>
            <p style={{ fontWeight: 700, fontSize: 16 }}>Alerts enabled!</p>
            <p style={{ fontSize: 13, color: "rgba(255,255,255,0.5)", marginTop: 4 }}>You'll now receive flash sale alerts in real time.</p>
            <a href="/" style={{ display: "inline-block", marginTop: 16, background: "linear-gradient(135deg, #D4007A, #7B61FF)", color: "#fff", padding: "12px 28px", borderRadius: 50, fontWeight: 600, fontSize: 14, textDecoration: "none" }}>
              Back to PNPtv
            </a>
          </div>
        ) : state === "blocked" ? (
          <div style={{ background: "rgba(248,113,113,0.1)", border: "1px solid rgba(248,113,113,0.3)", borderRadius: 12, padding: 20 }}>
            <p style={{ fontWeight: 700, fontSize: 15, marginBottom: 8 }}>🔕 Notifications blocked</p>
            <p style={{ fontSize: 13, color: "rgba(255,255,255,0.6)", marginBottom: 16 }}>
              Your browser blocked alerts for pnptv.app. To fix:
            </p>
            <ol style={{ fontSize: 13, color: "rgba(255,255,255,0.7)", paddingLeft: 20, lineHeight: 1.8 }}>
              <li>Tap the 🔒 lock icon in your browser address bar</li>
              <li>Tap <strong>Site settings</strong></li>
              <li>Set <strong>Notifications</strong> to <strong>Allow</strong></li>
              <li>Return here and tap Enable again</li>
            </ol>
            <button
              onClick={() => { setState("idle"); setLog([]); }}
              style={{ marginTop: 16, background: "rgba(255,255,255,0.1)", border: "1px solid rgba(255,255,255,0.15)", color: "#fff", padding: "10px 20px", borderRadius: 50, fontSize: 14, cursor: "pointer" }}
            >
              Try again
            </button>
          </div>
        ) : !info?.pushSupported ? (
          <div style={{ background: "rgba(251,191,36,0.1)", border: "1px solid rgba(251,191,36,0.3)", borderRadius: 12, padding: 20 }}>
            <p style={{ fontWeight: 700, fontSize: 15, marginBottom: 8 }}>⚠️ Push not available in this browser</p>
            <p style={{ fontSize: 13, color: "rgba(255,255,255,0.6)" }}>
              {/iPhone|iPad|iPod/i.test(navigator.userAgent) && !(info?.isStandalone)
                ? "On iPhone/iPad, you need to add PNPtv to your Home Screen first. Tap the Share button → \"Add to Home Screen\" → then open from there."
                : "Try opening this page in Chrome or Safari."}
            </p>
          </div>
        ) : (
          <button
            onClick={handleEnable}
            disabled={state === "asking"}
            style={{
              width: "100%",
              padding: "18px",
              background: state === "asking" ? "rgba(212,0,122,0.5)" : "linear-gradient(135deg, #D4007A, #7B61FF)",
              border: "none",
              borderRadius: 14,
              color: "#fff",
              fontSize: 17,
              fontWeight: 700,
              cursor: state === "asking" ? "default" : "pointer",
              letterSpacing: 0.3,
            }}
          >
            {state === "asking" ? "⏳ Connecting..." : "⚡ Enable Flash Alerts"}
          </button>
        )}

        {/* Log */}
        {log.length > 0 && (
          <div style={{ marginTop: 20, background: "rgba(0,0,0,0.4)", border: `1px solid ${border}`, borderRadius: 8, padding: 12 }}>
            <p style={{ fontSize: 11, color: "rgba(255,255,255,0.3)", marginBottom: 6 }}>Debug log</p>
            {log.map((l, i) => (
              <p key={i} style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", margin: "2px 0", fontFamily: "monospace", wordBreak: "break-all" }}>{l}</p>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
