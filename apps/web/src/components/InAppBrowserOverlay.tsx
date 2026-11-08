import { useEffect, useState } from "react";

type Platform = "ios" | "android";
type BrowserType = "twitter" | "instagram" | "facebook" | "tiktok" | "gsa";

interface InAppInfo {
  type: BrowserType;
  platform: Platform;
}

function detect(): InAppInfo | null {
  if (typeof navigator === "undefined") return null;
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/i.test(ua);
  const android = /Android/i.test(ua);

  if (/Twitter for iPhone|Twitter for iPad/i.test(ua)) return { type: "twitter", platform: "ios" };
  if (/TwitterAndroid/i.test(ua)) return { type: "twitter", platform: "android" };
  if (/Instagram/i.test(ua)) return { type: "instagram", platform: ios ? "ios" : "android" };
  if (/FBAN|FBAV/i.test(ua)) return { type: "facebook", platform: ios ? "ios" : "android" };
  if (/BytedanceWebview|musical_ly|TikTok/i.test(ua)) return { type: "tiktok", platform: ios ? "ios" : "android" };
  if (/GSA\//i.test(ua) && ios) return { type: "gsa", platform: "ios" };
  return null;
  void android; // suppress unused warning
}

const APP_NAMES: Record<BrowserType, string> = {
  twitter: "X (Twitter)",
  instagram: "Instagram",
  facebook: "Facebook",
  tiktok: "TikTok",
  gsa: "Google App",
};

function tryAndroidIntent() {
  const url = window.location.href;
  // intent:// opens the URL in the device's default browser (Chrome on most Android)
  const intent = `intent://${url.replace(/^https?:\/\//, "")}#Intent;scheme=https;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end`;
  window.location.href = intent;
}

function copyLink() {
  try {
    navigator.clipboard.writeText(window.location.href);
  } catch {
    // clipboard might be blocked in WebView — silent fallback
  }
}

export function InAppBrowserOverlay() {
  const [info, setInfo] = useState<InAppInfo | null>(null);
  const [copied, setCopied] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const detected = detect();
    if (!detected) return;

    // Android: auto-redirect via intent://, then show overlay as fallback
    if (detected.platform === "android") {
      tryAndroidIntent();
    }

    setInfo(detected);
  }, []);

  if (!info || dismissed) return null;

  const appName = APP_NAMES[info.type];
  const url = typeof window !== "undefined" ? window.location.href : "";

  const handleCopy = () => {
    copyLink();
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 99999,
        background: "rgba(0,0,0,0.92)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px 20px",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 420,
          background: "#18181b",
          borderRadius: 20,
          padding: "28px 24px",
          boxShadow: "0 24px 80px rgba(0,0,0,0.6)",
          border: "1px solid rgba(255,255,255,0.08)",
          textAlign: "center",
        }}
      >
        {/* Icon */}
        <div style={{ fontSize: 48, marginBottom: 12 }}>🌐</div>

        <h2 style={{ color: "#fff", fontSize: 20, fontWeight: 700, margin: "0 0 10px" }}>
          Open in your browser
        </h2>

        <p style={{ color: "#a1a1aa", fontSize: 14, lineHeight: 1.6, margin: "0 0 20px" }}>
          {appName}'s built-in browser blocks payments and login.
          Open this page in Safari or Chrome to continue.
        </p>

        {/* iOS instructions */}
        {info.platform === "ios" && (
          <div
            style={{
              background: "rgba(255,255,255,0.05)",
              borderRadius: 12,
              padding: "14px 16px",
              marginBottom: 20,
              textAlign: "left",
            }}
          >
            <p style={{ color: "#d4d4d8", fontSize: 13, margin: "0 0 8px", fontWeight: 600 }}>
              How to open in Safari:
            </p>
            <ol style={{ color: "#a1a1aa", fontSize: 13, lineHeight: 1.8, margin: 0, paddingLeft: 20 }}>
              <li>Tap the <strong style={{ color: "#fff" }}>···</strong> or <strong style={{ color: "#fff" }}>⋮</strong> menu at the top</li>
              <li>Choose <strong style={{ color: "#fff" }}>"Open in Safari"</strong></li>
              <li>Or copy the link below and paste it in Safari</li>
            </ol>
          </div>
        )}

        {/* Android instructions — shown as fallback if intent redirect didn't fire */}
        {info.platform === "android" && (
          <div
            style={{
              background: "rgba(255,255,255,0.05)",
              borderRadius: 12,
              padding: "14px 16px",
              marginBottom: 20,
              textAlign: "left",
            }}
          >
            <p style={{ color: "#d4d4d8", fontSize: 13, margin: "0 0 8px", fontWeight: 600 }}>
              If Chrome didn't open automatically:
            </p>
            <ol style={{ color: "#a1a1aa", fontSize: 13, lineHeight: 1.8, margin: 0, paddingLeft: 20 }}>
              <li>Tap the <strong style={{ color: "#fff" }}>⋮</strong> menu at the top right</li>
              <li>Choose <strong style={{ color: "#fff" }}>"Open in Chrome"</strong> or <strong style={{ color: "#fff" }}>"Open in browser"</strong></li>
              <li>Or copy the link below</li>
            </ol>
          </div>
        )}

        {/* Copy link button */}
        <button
          onClick={handleCopy}
          style={{
            width: "100%",
            padding: "13px 0",
            borderRadius: 12,
            background: copied ? "#16a34a" : "#f59e0b",
            color: copied ? "#fff" : "#000",
            fontWeight: 700,
            fontSize: 15,
            border: "none",
            cursor: "pointer",
            marginBottom: 10,
            transition: "background 0.2s",
          }}
        >
          {copied ? "✓ Link copied!" : "📋 Copy link"}
        </button>

        {/* Link display */}
        <div
          style={{
            background: "rgba(255,255,255,0.05)",
            borderRadius: 8,
            padding: "8px 12px",
            marginBottom: 16,
            fontSize: 11,
            color: "#71717a",
            wordBreak: "break-all",
            textAlign: "left",
          }}
        >
          {url}
        </div>

        {/* Dismiss — small and low-contrast so it's not the obvious CTA */}
        <button
          onClick={() => setDismissed(true)}
          style={{
            background: "none",
            border: "none",
            color: "#52525b",
            fontSize: 12,
            cursor: "pointer",
            padding: "4px 8px",
          }}
        >
          Continue anyway (some features may not work)
        </button>
      </div>
    </div>
  );
}
