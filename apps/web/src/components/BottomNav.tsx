import React, { useState, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useI18n } from "@/lib/i18n";

// ── Feature flag — Live tab hidden per redesign (4-tab nav) ─────────────────
const STREAMS_DEPRECATED = true;

// ─────────────────────────────────────────────────────────────────────────────
// Classic nav — unchanged, shown to all users except the preview account
// ─────────────────────────────────────────────────────────────────────────────

type ClassicNavId = "feed" | "hangouts" | "explore" | "channels" | "live" | "admin";

const classicNavItems: Array<{ id: ClassicNavId; to: string; icon: React.ReactNode }> = [
  {
    id: "feed",
    to: "/?view=feed",
    icon: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 20H5a2 2 0 01-2-2V6a2 2 0 012-2h10a2 2 0 012 2v1m2 13a2 2 0 01-2-2V7m2 13a2 2 0 002-2V9a2 2 0 00-2-2h-2m-4-3H9M7 16h6M7 8h6v4H7V8z" />
      </svg>
    ),
  },
  {
    id: "hangouts",
    to: "/?view=hangouts",
    icon: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
      </svg>
    ),
  },
  {
    id: "explore",
    to: "/nearby",
    icon: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9" />
      </svg>
    ),
  },
  {
    id: "channels",
    to: "/channels",
    icon: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
      </svg>
    ),
  },
  {
    id: "live",
    to: "/live",
    icon: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
      </svg>
    ),
  },
];

function ClassicNav() {
  const location = useLocation();
  const searchParams = new URLSearchParams(location.search);
  const viewParam = searchParams.get("view");
  const { nav } = useI18n();
  const { isAdmin } = useAuth();

  const getIsActive = (item: (typeof classicNavItems)[number]) => {
    if (item.id === "feed") {
      return location.pathname === "/" && viewParam !== "hangouts" && viewParam !== "home";
    }
    if (item.id === "hangouts") {
      return (location.pathname === "/" && viewParam === "hangouts") || location.pathname.startsWith("/chat");
    }
    if (item.id === "explore") return location.pathname.startsWith("/nearby");
    if (item.id === "channels") return location.pathname.startsWith("/channels");
    if (item.id === "admin") return location.pathname.startsWith("/admin");
    return location.pathname === item.to || location.pathname.startsWith(item.to + "/");
  };

  const adminItem: (typeof classicNavItems)[number] = {
    id: "admin",
    to: "/admin",
    icon: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
      </svg>
    ),
  };

  const visibleNavItems = [
    ...(STREAMS_DEPRECATED
      ? classicNavItems.filter((item) => item.id !== "live")
      : classicNavItems),
    ...(isAdmin ? [adminItem] : []),
  ];

  return (
    <nav className="bg-pnp-background border-t border-pnp-border safe-area-bottom">
      <div className="flex items-stretch justify-around w-full max-w-lg mx-auto px-1">
        {visibleNavItems.map((item) => {
          const active = getIsActive(item);
          const label = item.id === "feed" ? nav.feed
            : item.id === "hangouts" ? nav.hangouts
            : item.id === "explore" ? nav.explore
            : item.id === "channels" ? nav.channels
            : item.id === "admin" ? (nav.admin || "Admin")
            : nav.live;
          return (
            <NavLink
              key={item.id}
              to={item.to}
              end
              className={() =>
                `relative flex flex-col items-center gap-1 flex-1 pt-2 min-h-[56px] text-[12px] transition-colors ${
                  active
                    ? "text-[#D4007A] font-semibold"
                    : "text-pnp-textTertiary font-medium hover:text-pnp-textSecondary"
                }`
              }
            >
              {active && (
                <span
                  className="absolute top-0 left-1/2 -translate-x-1/2 w-6 h-0.5 rounded-full bg-[#D4007A]"
                  aria-hidden="true"
                />
              )}
              {item.icon}
              <span className="text-[12px]">{label}</span>
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Floating Island Nav — beta, santinofurioso only
// ─────────────────────────────────────────────────────────────────────────────

type NavMode = "island" | "classic";
type ActiveSheet = "pigs" | "content" | "you" | null;

// ── Shared sheet backdrop wrapper ────────────────────────────────────────────
function SheetBackdrop({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    // Keyboard dismiss
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", handler);
    // Body scroll lock — prevents background page scrolling through on iOS/Android
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", handler);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex flex-col"
      style={{
        // Solid fallback for browsers without backdrop-filter (old Firefox, some Android)
        background: "rgba(0,0,0,.72)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
      }}
    >
      <div className="flex-1" onClick={onClose} />
      {children}
    </div>,
    document.body
  );
}

// ── Island nav button ────────────────────────────────────────────────────────
function IslandBtn({
  icon,
  label,
  active,
  hasNotif,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  hasNotif?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`relative flex flex-col items-center gap-[3px] px-4 py-2 rounded-[22px] min-w-[52px] min-h-[44px] justify-center transition-all duration-200 ${
        active
          ? "bg-gradient-to-br from-[rgba(212,0,122,.28)] to-[rgba(123,97,255,.2)] ring-1 ring-[rgba(212,0,122,.35)]"
          : "hover:bg-white/5"
      }`}
    >
      {hasNotif && (
        <span className="absolute top-1 right-2 w-[7px] h-[7px] rounded-full bg-[#D4007A] border-[1.5px] border-[rgba(28,28,38,.92)]" />
      )}
      <span className={`transition-colors ${active ? "text-[#D4007A]" : "text-pnp-textTertiary"}`}>{icon}</span>
      <span className={`text-[9px] font-bold tracking-[.2px] transition-colors ${active ? "text-[#D4007A]" : "text-pnp-textTertiary"}`}>
        {label}
      </span>
    </button>
  );
}

const IslandDivider = () => <div className="w-px h-7 bg-white/10 mx-1" />;

// ── Meet Pigs Sheet ──────────────────────────────────────────────────────────
function MeetPigsSheet({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const { nav } = useI18n();
  const go = useCallback((to: string) => { onClose(); navigate(to); }, [onClose, navigate]);

  return (
    <SheetBackdrop onClose={onClose}>
      <div className="bg-[#0A0A0F] rounded-t-[28px] border-t border-white/10 px-5 pt-4 pb-10 safe-area-bottom overflow-y-auto overscroll-contain"
        style={{ maxHeight: "85dvh" }}>
        <div className="w-9 h-1 rounded-full bg-white/20 mx-auto mb-5" />
        <h2 className="text-[21px] font-black text-center text-pnp-textPrimary mb-1">{nav.sheetMeetPigsTitle || "Meet the Pigs 🐷"}</h2>
        <p className="text-[13px] text-center text-pnp-textSecondary mb-6 leading-relaxed">
          {nav.sheetMeetPigsSubtitle || "Hang out with the community or connect with someone nearby"}
        </p>

        <div className="flex flex-col gap-3">
          {/* Hangouts */}
          <button
            onClick={() => go("/?view=hangouts")}
            className="w-full text-left rounded-[20px] border border-[rgba(212,0,122,.25)] p-5 transition-all active:scale-[.98]"
            style={{ background: "linear-gradient(135deg,rgba(212,0,122,.1),rgba(123,97,255,.07))" }}
          >
            <div className="flex items-start justify-between mb-3">
              <div className="w-12 h-12 rounded-[14px] flex items-center justify-center text-[26px]"
                style={{ background: "rgba(212,0,122,.15)" }}>
                🏠
              </div>
              <span className="flex items-center gap-1.5 text-[10px] font-black px-2.5 py-1 rounded-full"
                style={{ background: "rgba(212,0,122,.15)", color: "#D4007A", border: "1px solid rgba(212,0,122,.3)" }}>
                <span className="w-1.5 h-1.5 rounded-full bg-[#D4007A] inline-block" />
                {nav.sheetBadgeLive || "LIVE"}
              </span>
            </div>
            <p className="text-[17px] font-black mb-1" style={{ background: "linear-gradient(90deg,#D4007A,#7B61FF)", WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent" }}>
              {nav.sheetPnpHangoutsTitle || "PNP Hangouts"}
            </p>
            <p className="text-[12px] text-pnp-textSecondary leading-relaxed mb-3">
              {nav.sheetPnpHangoutsDesc || "Join group chat rooms, hang out with the community, share music, and vibe together in real time."}
            </p>
            <span className="inline-flex items-center gap-1.5 text-[12px] font-bold px-4 py-2 rounded-full"
              style={{ background: "rgba(212,0,122,.15)", color: "#D4007A" }}>
              {nav.sheetPnpHangoutsCta || "Enter Hangouts"}
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </span>
          </button>

          {/* Connect */}
          <button
            onClick={() => go("/nearby")}
            className="w-full text-left rounded-[20px] border border-[rgba(34,197,94,.2)] p-5 transition-all active:scale-[.98]"
            style={{ background: "linear-gradient(135deg,rgba(34,197,94,.08),rgba(0,198,255,.05))" }}
          >
            <div className="flex items-start justify-between mb-3">
              <div className="w-12 h-12 rounded-[14px] flex items-center justify-center text-[26px]"
                style={{ background: "rgba(34,197,94,.12)" }}>
                🌍
              </div>
              <span className="flex items-center gap-1.5 text-[10px] font-black px-2.5 py-1 rounded-full"
                style={{ background: "rgba(34,197,94,.12)", color: "#22C55E", border: "1px solid rgba(34,197,94,.25)" }}>
                <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <circle cx="12" cy="12" r="3" /><path strokeLinecap="round" strokeLinejoin="round" d="M4.929 4.929a10 10 0 0114.142 0M7.757 7.757a6 6 0 018.486 0" />
                </svg>
                {nav.sheetBadgeNearby || "NEARBY"}
              </span>
            </div>
            <p className="text-[17px] font-black text-[#22C55E] mb-1">{nav.sheetPnpConnectTitle || "PNP Connect"}</p>
            <p className="text-[12px] text-pnp-textSecondary leading-relaxed mb-3">
              {nav.sheetPnpConnectDesc || "Find PNP members and models near you. Browse profiles, go 1-on-1, or book a private call."}
            </p>
            <span className="inline-flex items-center gap-1.5 text-[12px] font-bold px-4 py-2 rounded-full"
              style={{ background: "rgba(34,197,94,.12)", color: "#22C55E" }}>
              {nav.sheetPnpConnectCta || "Explore Nearby"}
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </span>
          </button>
        </div>
      </div>
    </SheetBackdrop>
  );
}

// ── Content Sheet ────────────────────────────────────────────────────────────
function ContentSheet({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const { nav } = useI18n();
  const go = useCallback((to: string) => { onClose(); navigate(to); }, [onClose, navigate]);

  const cards = [
    ...(!STREAMS_DEPRECATED ? [{
      icon: "📺",
      title: nav.sheetCardLiveShowsTitle || "Live Shows",
      desc: nav.sheetCardLiveShowsDesc || "Watch active PNP streams happening right now",
      cta: nav.sheetCardLiveShowsCta || "Watch now",
      to: "/live",
      accentColor: "#D4007A",
      bg: "rgba(212,0,122,.1)",
      border: "rgba(212,0,122,.3)",
      iconBg: "rgba(212,0,122,.15)",
      badge: <span className="flex items-center gap-1 text-[9px] font-black px-2 py-0.5 rounded-full" style={{ background: "rgba(212,0,122,.15)", color: "#D4007A", border: "1px solid rgba(212,0,122,.3)" }}><span className="w-1.5 h-1.5 rounded-full bg-[#D4007A] inline-block" />{nav.sheetBadgeLive || "LIVE"}</span>,
    }] : []),
    {
      icon: "📞",
      title: nav.sheetCardPrivateCallsTitle || "Private Calls",
      desc: nav.sheetCardPrivateCallsDesc || "Pick a model and book a 1-on-1 session directly",
      cta: nav.sheetCardPrivateCallsCta || "Book now",
      to: "/nearby?mode=calls",
      accentColor: "#7B61FF",
      bg: "rgba(123,97,255,.1)",
      border: "rgba(123,97,255,.3)",
      iconBg: "rgba(123,97,255,.15)",
      badge: null,
    },
    {
      icon: "📡",
      title: nav.sheetCardChannelsTitle || "PNP Channels",
      desc: nav.sheetCardChannelsDesc || "Videos, series and exclusive content drops",
      cta: nav.sheetCardChannelsCta || "Browse",
      to: "/channels",
      accentColor: "#FFB454",
      bg: "rgba(255,180,84,.08)",
      border: "rgba(255,180,84,.25)",
      iconBg: "rgba(255,180,84,.12)",
      badge: <span className="text-[9px] font-black px-2 py-0.5 rounded-full" style={{ background: "rgba(34,197,94,.12)", color: "#22C55E", border: "1px solid rgba(34,197,94,.25)" }}>{nav.sheetBadgeFreePlus || "FREE+"}</span>,
    },
    {
      icon: "⭐",
      title: nav.sheetCardCreatorsTitle || "Creators",
      desc: nav.sheetCardCreatorsDesc || "Find your favourite PNP Model and follow them",
      cta: nav.sheetCardCreatorsCta || "Explore",
      to: "/models",
      accentColor: "#22C55E",
      bg: "rgba(34,197,94,.08)",
      border: "rgba(34,197,94,.2)",
      iconBg: "rgba(34,197,94,.12)",
      badge: null,
    },
  ];

  return (
    <SheetBackdrop onClose={onClose}>
      <div className="bg-[#0A0A0F] rounded-t-[28px] border-t border-white/10 px-5 pt-4 pb-10 safe-area-bottom overflow-y-auto overscroll-contain"
        style={{ maxHeight: "85dvh" }}>
        <div className="w-9 h-1 rounded-full bg-white/20 mx-auto mb-5" />
        <h2 className="text-[21px] font-black text-center text-pnp-textPrimary mb-1">{nav.sheetContentTitle || "What are you into? 🎬"}</h2>
        <p className="text-[13px] text-center text-pnp-textSecondary mb-5 leading-relaxed">
          {nav.sheetContentSubtitle || "Tune in live or explore content at your own pace"}
        </p>

        {/* Live section — hidden when streams are deprecated */}
        {!STREAMS_DEPRECATED && (
          <>
            <div className="flex items-center gap-2 mb-3">
              <span className="text-[10px] font-black uppercase tracking-[.8px] text-pnp-textSecondary">{nav.sheetContentSectionLive || "🔴 Live"}</span>
              <div className="flex-1 h-px bg-white/8" />
            </div>
            <div className="grid grid-cols-2 gap-3 mb-4 min-[340px]:grid-cols-2 grid-cols-1">
              {cards.slice(0, 2).map((c) => (
                <button key={c.title} onClick={() => go(c.to)}
                  className="text-left rounded-[18px] border p-4 transition-all active:scale-[.97] flex flex-col gap-3"
                  style={{ background: `linear-gradient(135deg,${c.bg},transparent)`, borderColor: c.border }}>
                  <div className="flex items-start justify-between">
                    <div className="w-11 h-11 rounded-[13px] flex items-center justify-center text-[22px]" style={{ background: c.iconBg }}>{c.icon}</div>
                    {c.badge}
                  </div>
                  <div>
                    <p className="text-[14px] font-black mb-0.5" style={{ color: c.accentColor }}>{c.title}</p>
                    <p className="text-[11px] text-pnp-textSecondary leading-relaxed">{c.desc}</p>
                  </div>
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold px-3 py-1.5 rounded-full self-start"
                    style={{ background: `${c.iconBg}`, color: c.accentColor }}>
                    {c.cta}
                    <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
                  </span>
                </button>
              ))}
            </div>
          </>
        )}

        {/* Content section */}
        <div className="flex items-center gap-2 mb-3">
          <span className="text-[10px] font-black uppercase tracking-[.8px] text-pnp-textSecondary">{nav.sheetContentSectionContent || "🎞 Content"}</span>
          <div className="flex-1 h-px bg-white/8" />
        </div>
        <div className="grid grid-cols-2 gap-3 min-[340px]:grid-cols-2 grid-cols-1">
          {(STREAMS_DEPRECATED ? cards : cards.slice(2)).map((c) => (
            <button key={c.title} onClick={() => go(c.to)}
              className="text-left rounded-[18px] border p-4 transition-all active:scale-[.97] flex flex-col gap-3"
              style={{ background: `linear-gradient(135deg,${c.bg},transparent)`, borderColor: c.border }}>
              <div className="flex items-start justify-between">
                <div className="w-11 h-11 rounded-[13px] flex items-center justify-center text-[22px]" style={{ background: c.iconBg }}>{c.icon}</div>
                {c.badge}
              </div>
              <div>
                <p className="text-[14px] font-black mb-0.5" style={{ color: c.accentColor }}>{c.title}</p>
                <p className="text-[11px] text-pnp-textSecondary leading-relaxed">{c.desc}</p>
              </div>
              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-3 py-1.5 rounded-full self-start"
                style={{ background: `${c.iconBg}`, color: c.accentColor }}>
                {c.cta}
                <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
              </span>
            </button>
          ))}
        </div>
      </div>
    </SheetBackdrop>
  );
}

// ── You Sheet ────────────────────────────────────────────────────────────────
function YouSheet({ onClose, onSwitchMode }: { onClose: () => void; onSwitchMode?: (mode: NavMode) => void }) {
  const navigate = useNavigate();
  const { user, isAdmin, isCreatorAdmin, logout } = useAuth();
  const { nav } = useI18n();
  const go = useCallback((to: string) => { onClose(); navigate(to); }, [onClose, navigate]);
  const handleSignOut = useCallback(async () => {
    onClose();
    try { await logout(); } catch { /* ignore */ }
    navigate("/login");
  }, [onClose, logout, navigate]);

  const initials = user?.displayName?.charAt(0)?.toUpperCase() || user?.username?.charAt(0)?.toUpperCase() || "?";
  const tierRaw = (user?.tier || "free").toLowerCase();
  const tierLabel = tierRaw === "prime" ? (nav.tierPrime || "PRIME") : tierRaw === "member" ? (nav.tierMember || "MEMBER") : (nav.tierFree || "FREE");
  const tierColor = tierRaw === "prime" ? "#FFB454" : tierRaw === "member" ? "#60A5FA" : "#8A8A8E";
  const tierBg = tierRaw === "prime" ? "rgba(255,180,84,.12)" : tierRaw === "member" ? "rgba(96,165,250,.1)" : "rgba(255,255,255,.05)";
  const tierBorder = tierRaw === "prime" ? "rgba(255,180,84,.3)" : tierRaw === "member" ? "rgba(96,165,250,.2)" : "rgba(255,255,255,.1)";

  const menuItems = [
    { icon: "👤", label: nav.youProfileLabel || nav.profile, sub: nav.youProfileSub || "", to: "/profile", color: "#D4007A", bg: "rgba(212,0,122,.12)" },
    { icon: "🌟", label: nav.myAccess, sub: nav.youMyAccessSub || "", to: "/my-access", color: "#FFB454", bg: "rgba(255,180,84,.1)" },
    { icon: "⚙️", label: nav.settings, sub: nav.youSettingsSub || "", to: "/settings", color: "#8A8A8E", bg: "rgba(255,255,255,.06)" },
    { icon: "💚", label: nav.youWellnessLabel || nav.selfCare, sub: nav.youWellnessSub || "", to: "/self-care", color: "#22C55E", bg: "rgba(34,197,94,.1)" },
  ];

  return (
    <SheetBackdrop onClose={onClose}>
      <div className="bg-[#0A0A0F] rounded-t-[28px] border-t border-white/10 pb-10 safe-area-bottom overflow-y-auto overscroll-contain"
        style={{ maxHeight: "85dvh" }}>
        <div className="w-9 h-1 rounded-full bg-white/20 mx-auto mt-4 mb-0" />

        {/* Profile header */}
        <div className="flex items-center gap-4 px-5 py-4 border-b border-white/8">
          <div className="w-[52px] h-[52px] rounded-full flex items-center justify-center text-[20px] font-black flex-shrink-0"
            style={{ background: "linear-gradient(135deg,#D4007A,#7B61FF)", boxShadow: "0 0 0 2.5px #0A0A0F, 0 0 0 4px #22C55E" }}>
            {user?.photoUrl
              ? <img src={user.photoUrl} className="w-full h-full rounded-full object-cover" />
              : initials}
          </div>
          <div className="flex-1 min-w-0">
            <p className="font-black text-[16px] text-pnp-textPrimary truncate">{user?.displayName || user?.username}</p>
            <p className="text-[12px] text-pnp-textSecondary truncate">@{user?.username}</p>
            <span className="inline-flex items-center gap-1 text-[10px] font-black px-2 py-0.5 rounded-full mt-1"
              style={{ background: tierBg, color: tierColor, border: `1px solid ${tierBorder}` }}>
              {tierRaw === "prime" && "★ "}{tierLabel}
            </span>
          </div>
        </div>

        {/* Menu items */}
        <div className="px-3 pt-2">
          {menuItems.map((item) => (
            <button key={item.to} onClick={() => go(item.to)}
              className="w-full flex items-center gap-4 px-3 py-3 rounded-[14px] transition-all active:bg-white/5 text-left">
              <div className="w-10 h-10 rounded-[11px] flex items-center justify-center text-[18px] flex-shrink-0" style={{ background: item.bg }}>{item.icon}</div>
              <div className="flex-1 min-w-0">
                <p className="text-[14px] font-semibold text-pnp-textPrimary">{item.label}</p>
                <p className="text-[11px] text-pnp-textSecondary">{item.sub}</p>
              </div>
              <svg className="w-4 h-4 text-pnp-textSecondary flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          ))}

          {onSwitchMode && (
            <div className="mt-1 pt-1 border-t border-white/8">
              <div className="flex items-center justify-between px-3 py-3 rounded-[14px]">
                <div>
                  <p className="text-[14px] font-semibold text-pnp-textPrimary">{nav.youNavigation || "Navigation"}</p>
                  <p className="text-[11px] text-pnp-textSecondary">{nav.youSwitchStyles || "Switch styles"}</p>
                </div>
                <div className="flex items-center gap-0.5 p-1 rounded-full"
                  style={{ background: "rgba(255,255,255,.06)", border: "1px solid rgba(255,255,255,.1)" }}>
                  <button
                    onClick={() => { onSwitchMode("classic"); onClose(); }}
                    className="px-3 py-1 rounded-full text-[11px] font-bold transition-all"
                    style={{ background: "transparent", color: "#8A8A8E" }}
                  >
                    {nav.youNavClassic || "Classic"}
                  </button>
                  <button
                    className="px-3 py-1 rounded-full text-[11px] font-bold"
                    style={{ background: "linear-gradient(135deg,#D4007A,#7B61FF)", color: "#fff" }}
                  >
                    {nav.youNavCruise || "🚢 Cruise"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {(isCreatorAdmin || isAdmin) && (
            <div className="mt-1 pt-1 border-t border-white/8">
              {isCreatorAdmin && (
                <button onClick={() => go("/creators")}
                  className="w-full flex items-center gap-4 px-3 py-3 rounded-[14px] transition-all active:bg-white/5 text-left">
                  <div className="w-10 h-10 rounded-[11px] flex items-center justify-center text-[18px]" style={{ background: "rgba(255,180,84,.1)" }}>🎬</div>
                  <div className="flex-1 min-w-0">
                    <p className="text-[14px] font-semibold" style={{ color: "#FFB454" }}>{nav.youCreatorStudio || "Creator Studio"}</p>
                    <p className="text-[11px] text-pnp-textSecondary">{nav.youCreatorStudioSub || "Content, earnings & live"}</p>
                  </div>
                  <span className="text-[9px] font-black px-2 py-0.5 rounded-full" style={{ background: "rgba(255,180,84,.15)", color: "#FFB454", border: "1px solid rgba(255,180,84,.3)" }}>{nav.youBadgeCreator || "CREATOR"}</span>
                  <svg className="w-4 h-4 text-pnp-textSecondary flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
                </button>
              )}
              {isAdmin && (
                <button onClick={() => go("/admin")}
                  className="w-full flex items-center gap-4 px-3 py-3 rounded-[14px] transition-all active:bg-white/5 text-left">
                  <div className="w-10 h-10 rounded-[11px] flex items-center justify-center text-[18px]" style={{ background: "rgba(123,97,255,.1)" }}>🛡️</div>
                  <div className="flex-1 min-w-0">
                    <p className="text-[14px] font-semibold" style={{ color: "#7B61FF" }}>{nav.youAdminPanel || "Admin Panel"}</p>
                    <p className="text-[11px] text-pnp-textSecondary">{nav.youAdminPanelSub || "Manage platform"}</p>
                  </div>
                  <span className="text-[9px] font-black px-2 py-0.5 rounded-full" style={{ background: "rgba(123,97,255,.15)", color: "#7B61FF", border: "1px solid rgba(123,97,255,.3)" }}>{nav.youBadgeAdmin || "ADMIN"}</span>
                  <svg className="w-4 h-4 text-pnp-textSecondary flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
                </button>
              )}
            </div>
          )}

          <div className="mt-1 pt-1 border-t border-white/8">
            <button onClick={handleSignOut}
              className="w-full flex items-center gap-4 px-3 py-3 rounded-[14px] transition-all active:bg-white/5 text-left">
              <div className="w-10 h-10 rounded-[11px] flex items-center justify-center flex-shrink-0" style={{ background: "rgba(255,255,255,.05)" }}>
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} style={{ color: "#8A8A8E" }}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                </svg>
              </div>
              <p className="text-[14px] font-semibold text-pnp-textSecondary">{nav.signOut || "Sign out"}</p>
            </button>
          </div>
        </div>
      </div>
    </SheetBackdrop>
  );
}

// Cruise switch is now surfaced in Settings → Preferences (2026-08-01).
// The old floating FAB was noisy and confused users who tapped it by accident;
// the toggle lives with other display/nav preferences instead.

// ── Floating Island Nav ──────────────────────────────────────────────────────
function FloatingIslandNav({ onSwitchMode }: { onSwitchMode: (mode: NavMode) => void }) {
  const [sheet, setSheet] = useState<ActiveSheet>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const { nav } = useI18n();

  // Close any open sheet on route change
  useEffect(() => { setSheet(null); }, [location.pathname, location.search]);

  // Signal to Layout that we're in cruise mode so it can reposition the announcement strip
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("pnp-cruise-mode", { detail: true }));
    return () => { window.dispatchEvent(new CustomEvent("pnp-cruise-mode", { detail: false })); };
  }, []);

  const toggle = (s: ActiveSheet) => setSheet((prev) => (prev === s ? null : s));

  const isHome =
    location.pathname === "/" &&
    !location.search.includes("hangouts") &&
    !location.search.includes("home");

  return (
    <>
      {sheet === "pigs" && <MeetPigsSheet onClose={() => setSheet(null)} />}
      {sheet === "content" && <ContentSheet onClose={() => setSheet(null)} />}
      {sheet === "you" && <YouSheet onClose={() => setSheet(null)} onSwitchMode={onSwitchMode} />}

      {/* Floating pill */}
      <div
        className="fixed left-1/2 z-[100] flex items-center px-2 py-2 rounded-full"
        style={{
          // translate3d forces GPU layer on iOS Safari — avoids the fixed+transform repaint bug
          transform: "translate3d(-50%, 0, 0)",
          // Safe-area-aware bottom so it clears the iPhone home indicator
          bottom: "calc(1.75rem + env(safe-area-inset-bottom, 0px))",
          // Solid fallback for @supports(backdrop-filter) failures (old Firefox, WebView)
          background: "rgba(22,22,30,.96)",
          backdropFilter: "blur(24px)",
          WebkitBackdropFilter: "blur(24px)",
          border: "1px solid rgba(255,255,255,.12)",
          boxShadow: "0 8px 32px rgba(0,0,0,.65), inset 0 0 0 1px rgba(255,255,255,.04)",
          // Prevent line-break of pill on narrow screens
          whiteSpace: "nowrap",
        }}
        translate="no"
      >
        {/* Home */}
        <IslandBtn
          label={nav.islandHome || "Home"}
          active={isHome && sheet === null}
          onClick={() => { setSheet(null); navigate("/"); }}
          icon={
            <svg className="w-[22px] h-[22px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
            </svg>
          }
        />

        <IslandDivider />

        {/* Meet Pigs */}
        <IslandBtn
          label={nav.islandPigs || "Pigs"}
          active={sheet === "pigs"}
          onClick={() => toggle("pigs")}
          icon={
            <svg className="w-[22px] h-[22px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
              <circle cx="12" cy="12" r="9" />
              <circle cx="9" cy="12" r="1.5" fill="currentColor" stroke="none" />
              <circle cx="15" cy="12" r="1.5" fill="currentColor" stroke="none" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M8.5 8.5C9.5 7.5 10.6 7 12 7s2.5.5 3.5 1.5" />
            </svg>
          }
        />

        {/* Content */}
        <IslandBtn
          label={nav.islandContent || "Content"}
          active={sheet === "content"}
          onClick={() => toggle("content")}
          icon={
            <svg className="w-[22px] h-[22px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          }
        />

        <IslandDivider />

        {/* You */}
        <IslandBtn
          label={nav.islandYou || "You"}
          active={sheet === "you"}
          hasNotif
          onClick={() => toggle("you")}
          icon={
            <svg className="w-[22px] h-[22px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
            </svg>
          }
        />
      </div>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Main export — routes to the right nav based on username + stored preference
// ─────────────────────────────────────────────────────────────────────────────
export function BottomNav() {
  const { user } = useAuth();
  const [navMode, setNavMode] = useState<NavMode>(() =>
    (localStorage.getItem("pnp_nav_mode") as NavMode) || "classic"
  );

  const switchMode = useCallback((mode: NavMode) => {
    localStorage.setItem("pnp_nav_mode", mode);
    setNavMode(mode);
  }, []);

  // Settings → Preferences pushes mode changes into the app without a full
  // reload — listen for the CustomEvent it dispatches.
  useEffect(() => {
    const handler = (e: Event) => {
      const next = (e as CustomEvent<NavMode>).detail;
      if (next === "classic" || next === "island") setNavMode(next);
    };
    window.addEventListener("pnp-nav-mode-change", handler);
    return () => window.removeEventListener("pnp-nav-mode-change", handler);
  }, []);

  if (navMode === "island") return <FloatingIslandNav onSwitchMode={switchMode} />;
  return <ClassicNav />;
}
