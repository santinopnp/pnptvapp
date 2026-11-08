import React, { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";

const API_BASE = import.meta.env.VITE_API_URL || "https://pnptv.app";

const POST_ID = 20614;
const VIDEO_URL = `${API_BASE}/uploads/posts/tus-8599671840-1794105519776-777354.mp4`;
const STORAGE_KEY = `pnptv:promo:seen:${POST_ID}`;

const SKIP_ROUTES = [
  "/subscribe", "/lifetime", "/donate", "/checkout",
  "/onboarding", "/login", "/register", "/verify",
  "/main-stage", "/chat/", "/call/", "/dm",
  "/yearly50", "/lifetime50", "/lifetime100",
];

export function PromoPostModal() {
  const { isAuthenticated, isLoading, user } = useAuth();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (isLoading || !isAuthenticated) return;
    if (!user?.ageVerified || !user?.termsAccepted) return;
    if (SKIP_ROUTES.some((r) => location.pathname.startsWith(r))) return;
    if (sessionStorage.getItem(STORAGE_KEY)) return;

    const timer = setTimeout(() => setOpen(true), 1500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, isAuthenticated, user?.ageVerified, user?.termsAccepted]);

  useEffect(() => {
    if (open) videoRef.current?.play().catch(() => {});
  }, [open]);

  const dismiss = () => {
    sessionStorage.setItem(STORAGE_KEY, "1");
    setOpen(false);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4"
      onClick={dismiss}
    >
      <div
        className="relative w-full max-w-2xl rounded-2xl overflow-hidden bg-zinc-900 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Close button */}
        <button
          onClick={dismiss}
          className="absolute top-3 right-3 z-10 w-9 h-9 flex items-center justify-center rounded-full bg-black/60 text-white hover:bg-black/80 transition-colors"
          aria-label="Close"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>

        {/* Video */}
        <video
          ref={videoRef}
          src={VIDEO_URL}
          className="w-full max-h-[55vh] object-cover"
          autoPlay
          muted
          loop
          playsInline
          controls={false}
        />

        {/* Content */}
        <div className="p-5">
          <p className="text-white font-bold text-lg leading-snug mb-1">
            HEY PAPIS, PNPTV NEEDS YOUR SUPPORT! 💕💎🔥
          </p>
          <p className="text-zinc-300 text-sm leading-relaxed mb-5">
            We need to raise $800 before Monday to keep the site up. We've enabled
            Lifetime membership for <span className="text-amber-400 font-semibold">$50</span> and
            a donate page. Thank you all for your support.
          </p>

          <div className="flex flex-col sm:flex-row gap-3">
            <Link
              to="/lifetime100"
              onClick={dismiss}
              className="flex-1 text-center bg-amber-500 hover:bg-amber-400 text-black font-bold py-3 px-4 rounded-xl transition-colors text-sm"
            >
              💎 LIFETIME PRIME — $50
            </Link>
            <Link
              to="/donate"
              onClick={dismiss}
              className="flex-1 text-center bg-white/10 hover:bg-white/20 text-white font-semibold py-3 px-4 rounded-xl transition-colors text-sm border border-white/20"
            >
              🫶 Donate
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
