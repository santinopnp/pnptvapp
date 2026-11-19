import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Helmet } from "react-helmet-async";
import { useParams, useNavigate } from "react-router-dom";
import {
  getPublicCreatorBookingInfo,
  holdSlot,
  type PublicBookingCreator,
  type PublicBookingMediaItem,
  type PublicBookingPackage,
  type PublicBookingSlot,
} from "@/lib/api";
import { useAuth } from "@/hooks/useAuth";

// ─── Utility helpers ──────────────────────────────────────────────────────────

function cn(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

/** Viewer-local timezone string, e.g. "America/Bogota" */
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Parse an ISO string to a Date — guards against bad input */
function parseDate(iso: string): Date {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? new Date() : d;
}

/** Format a Date to "h:mm a" in viewer local time */
function formatTime(date: Date): string {
  return date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: LOCAL_TZ,
  });
}

/** Format a Date to "EEE d" (e.g. "Mon 18") in viewer local time */
function formatDayLabel(date: Date): { dow: string; day: string } {
  const dow = date.toLocaleDateString("en-US", { weekday: "short", timeZone: LOCAL_TZ });
  const day = date.toLocaleDateString("en-US", { day: "numeric", timeZone: LOCAL_TZ });
  return { dow, day };
}

/** Returns true if two Dates fall on the same calendar day in LOCAL_TZ */
function isSameLocalDay(a: Date, b: Date): boolean {
  const fmt = (d: Date) =>
    d.toLocaleDateString("en-US", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: LOCAL_TZ });
  return fmt(a) === fmt(b);
}

/** Returns the start of a local calendar day (midnight in LOCAL_TZ) for a given Date */
function startOfLocalDay(date: Date): Date {
  const str = date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: LOCAL_TZ,
  });
  // str = "MM/DD/YYYY"
  const [mm, dd, yyyy] = str.split("/");
  // Build a date from the components in local time using ISO format with the tz offset trick
  return new Date(`${yyyy}-${mm}-${dd}T00:00:00`);
}

// ─── Spinner ──────────────────────────────────────────────────────────────────

function Spinner({ size = 20 }: { size?: number }) {
  return (
    <svg
      className="animate-spin"
      style={{ width: size, height: size, color: "#D4007A" }}
      fill="none"
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

// ─── Inline toast (page-local, not the global notification toast) ─────────────

interface InlineToastProps {
  message: string;
  onDismiss: () => void;
}

function InlineToast({ message, onDismiss }: InlineToastProps) {
  useEffect(() => {
    const t = setTimeout(onDismiss, 5000);
    return () => clearTimeout(t);
  }, [onDismiss]);

  return (
    <div
      role="alert"
      aria-live="polite"
      className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-2rem)] max-w-sm"
    >
      <div
        className="flex items-center gap-3 px-4 py-3 rounded-xl shadow-xl"
        style={{
          background: "rgba(30,30,30,0.96)",
          border: "1px solid rgba(255,183,0,0.40)",
          backdropFilter: "blur(12px)",
        }}
      >
        <svg
          className="w-4 h-4 flex-shrink-0"
          style={{ color: "#FFD60A" }}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
        </svg>
        <p className="flex-1 text-sm font-medium text-white leading-snug">{message}</p>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="flex-shrink-0 min-w-[44px] min-h-[44px] flex items-center justify-center -mr-2"
          style={{ color: "rgba(255,255,255,0.45)" }}
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
            <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
          </svg>
        </button>
      </div>
    </div>
  );
}

// ─── Media lightbox ───────────────────────────────────────────────────────────

interface LightboxProps {
  items: PublicBookingMediaItem[];
  initialIndex: number;
  onClose: () => void;
}

function Lightbox({ items, initialIndex, onClose }: LightboxProps) {
  const [index, setIndex] = useState(initialIndex);

  const prev = useCallback(() => setIndex((i) => Math.max(0, i - 1)), []);
  const next = useCallback(() => setIndex((i) => Math.min(items.length - 1, i + 1)), [items.length]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") prev();
      if (e.key === "ArrowRight") next();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, prev, next]);

  const item = items[index];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Media lightbox"
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(0,0,0,0.92)" }}
    >
      {/* Close */}
      <button
        type="button"
        aria-label="Close lightbox"
        onClick={onClose}
        className="absolute top-4 right-4 z-10 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full transition-colors"
        style={{ background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.14)" }}
      >
        <svg viewBox="0 0 20 20" fill="currentColor" className="w-5 h-5 text-white" aria-hidden="true">
          <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
        </svg>
      </button>

      {/* Prev */}
      {index > 0 && (
        <button
          type="button"
          aria-label="Previous media"
          onClick={prev}
          className="absolute left-3 top-1/2 -translate-y-1/2 z-10 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full transition-colors"
          style={{ background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.14)" }}
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="w-5 h-5 text-white" aria-hidden="true">
            <path fillRule="evenodd" d="M12.79 5.23a.75.75 0 01-.02 1.06L8.832 10l3.938 3.71a.75.75 0 11-1.04 1.08l-4.5-4.25a.75.75 0 010-1.08l4.5-4.25a.75.75 0 011.06.02z" clipRule="evenodd" />
          </svg>
        </button>
      )}

      {/* Media */}
      <div className="max-w-full max-h-full px-14 py-16 flex items-center justify-center w-full h-full">
        {item.type === "photo" ? (
          <img
            src={item.url}
            alt={item.caption ?? ""}
            className="max-w-full max-h-full object-contain rounded-xl"
            style={{ maxHeight: "calc(100vh - 8rem)" }}
          />
        ) : (
          <video
            src={item.url}
            poster={item.thumbUrl ?? undefined}
            controls
            playsInline
            className="max-w-full max-h-full rounded-xl"
            style={{ maxHeight: "calc(100vh - 8rem)" }}
          />
        )}
      </div>

      {/* Next */}
      {index < items.length - 1 && (
        <button
          type="button"
          aria-label="Next media"
          onClick={next}
          className="absolute right-3 top-1/2 -translate-y-1/2 z-10 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-full transition-colors"
          style={{ background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.14)" }}
        >
          <svg viewBox="0 0 20 20" fill="currentColor" className="w-5 h-5 text-white" aria-hidden="true">
            <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
          </svg>
        </button>
      )}

      {/* Caption + counter */}
      <div className="absolute bottom-4 left-0 right-0 flex flex-col items-center gap-1 px-6">
        {item.caption && (
          <p className="text-xs text-center" style={{ color: "rgba(255,255,255,0.65)" }}>
            {item.caption}
          </p>
        )}
        <p className="text-[10px]" style={{ color: "rgba(255,255,255,0.35)" }}>
          {index + 1} / {items.length}
        </p>
      </div>
    </div>
  );
}

// ─── Section 1: Header ────────────────────────────────────────────────────────

interface BookingHeaderProps {
  creator: PublicBookingCreator;
}

function BookingHeader({ creator }: BookingHeaderProps) {
  const hasCover = Boolean(creator.coverUrl);

  return (
    <div className="relative w-full">
      {/* Cover */}
      <div
        className="w-full"
        style={{
          height: "180px",
          background: hasCover
            ? undefined
            : "linear-gradient(135deg, rgba(212,0,122,0.35) 0%, rgba(123,97,255,0.30) 60%, rgba(18,18,18,0) 100%)",
        }}
      >
        {hasCover && (
          <img
            src={creator.coverUrl!}
            alt=""
            aria-hidden="true"
            className="w-full h-full object-cover"
            onError={(e) => {
              const el = e.target as HTMLImageElement;
              el.style.display = "none";
            }}
          />
        )}
        {/* gradient scrim at bottom */}
        <div
          className="absolute inset-x-0 bottom-0"
          style={{
            height: "100px",
            background: "linear-gradient(to top, #121212 0%, transparent 100%)",
          }}
          aria-hidden="true"
        />
      </div>

      {/* Avatar + name row — overlaps the cover bottom */}
      <div className="px-4 pb-4" style={{ marginTop: "-40px", position: "relative" }}>
        <div className="flex items-end gap-3">
          {/* Avatar */}
          <div
            className="flex-shrink-0 rounded-full overflow-hidden"
            style={{
              width: 72,
              height: 72,
              border: "2.5px solid rgba(212,0,122,0.55)",
              background: "rgba(30,30,30,1)",
            }}
          >
            {creator.photoUrl ? (
              <img
                src={creator.photoUrl}
                alt={creator.displayName}
                className="w-full h-full object-cover"
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = "none";
                }}
              />
            ) : (
              <div
                className="w-full h-full flex items-center justify-center text-2xl font-black text-white"
                style={{ background: "linear-gradient(135deg, rgba(212,0,122,0.4), rgba(123,97,255,0.4))" }}
              >
                {creator.displayName.charAt(0).toUpperCase()}
              </div>
            )}
          </div>

          {/* Name + handle + accepting badge */}
          <div className="flex-1 min-w-0 pb-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h1 className="text-xl font-black text-white leading-tight break-words">
                {creator.displayName}
              </h1>
              {creator.acceptingNow && (
                <span
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold flex-shrink-0"
                  style={{
                    background: "rgba(52,211,153,0.12)",
                    border: "1px solid rgba(52,211,153,0.35)",
                    color: "rgba(52,211,153,0.95)",
                  }}
                >
                  {/* Pulsing dot — custom keyframes via inline style */}
                  <span
                    className="w-1.5 h-1.5 rounded-full"
                    style={{
                      background: "#34d399",
                      animation: "booking-accepting-pulse 1.8s ease-in-out infinite",
                    }}
                  />
                  Accepting calls now
                </span>
              )}
            </div>
            <p className="text-xs mt-0.5" style={{ color: "rgba(255,255,255,0.40)" }}>
              @{creator.username}
            </p>
          </div>
        </div>

        {/* Booking intro — only shown when present */}
        {creator.bookingIntro && (
          <p
            className="mt-3 text-sm leading-relaxed break-words"
            style={{ color: "rgba(255,255,255,0.68)" }}
          >
            {creator.bookingIntro}
          </p>
        )}
      </div>
    </div>
  );
}

// ─── Section 2: Sample media grid ─────────────────────────────────────────────

interface MediaGridProps {
  items: PublicBookingMediaItem[];
}

function MediaGrid({ items }: MediaGridProps) {
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  if (items.length === 0) return null;

  return (
    <section aria-label="Sample media" className="px-4">
      <h2 className="text-sm font-black text-white mb-3 uppercase tracking-wide" style={{ fontSize: "11px", letterSpacing: "0.08em" }}>
        Preview
      </h2>
      <div className="grid grid-cols-2 gap-1.5 md:grid-cols-3">
        {items.map((item, i) => (
          <button
            key={item.id}
            type="button"
            aria-label={item.caption ? `Open media: ${item.caption}` : `Open media ${i + 1}`}
            onClick={() => setLightboxIndex(i)}
            className="relative overflow-hidden rounded-xl transition-opacity active:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
            style={{
              aspectRatio: "1",
              background: "rgba(30,30,30,1)",
              border: "1px solid rgba(255,255,255,0.07)",
              // ring offset matches page bg
              outline: "none",
            }}
          >
            {item.type === "photo" ? (
              <img
                src={item.url}
                alt={item.caption ?? ""}
                className="w-full h-full object-cover"
                loading="lazy"
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = "none";
                }}
              />
            ) : (
              <>
                {item.thumbUrl ? (
                  <img
                    src={item.thumbUrl}
                    alt={item.caption ?? ""}
                    className="w-full h-full object-cover"
                    loading="lazy"
                  />
                ) : (
                  <div
                    className="w-full h-full flex items-center justify-center"
                    style={{ background: "rgba(255,255,255,0.03)" }}
                  >
                    <svg className="w-6 h-6" style={{ color: "rgba(255,255,255,0.3)" }} fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </div>
                )}
                {/* Video play overlay */}
                <div
                  className="absolute inset-0 flex items-center justify-center"
                  style={{ background: "rgba(0,0,0,0.30)" }}
                  aria-hidden="true"
                >
                  <div
                    className="w-9 h-9 rounded-full flex items-center justify-center"
                    style={{ background: "rgba(0,0,0,0.60)", border: "1.5px solid rgba(255,255,255,0.35)" }}
                  >
                    <svg className="w-4 h-4 text-white translate-x-px" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </div>
                </div>
              </>
            )}
          </button>
        ))}
      </div>

      {lightboxIndex !== null && (
        <Lightbox
          items={items}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </section>
  );
}

// ─── Section 3: Packages menu ─────────────────────────────────────────────────

interface PackageCardProps {
  pkg: PublicBookingPackage;
  selected: boolean;
  onSelect: () => void;
}

function PackageCard({ pkg, selected, onSelect }: PackageCardProps) {
  const title = pkg.title ?? `${pkg.durationMinutes}-min call`;

  return (
    <div
      role="radio"
      aria-checked={selected}
      tabIndex={0}
      className="rounded-2xl overflow-hidden transition-all duration-150 cursor-pointer active:scale-[0.98]"
      style={{
        background: selected
          ? "linear-gradient(135deg, rgba(212,0,122,0.12) 0%, rgba(123,97,255,0.09) 100%)"
          : "rgba(255,255,255,0.04)",
        border: selected
          ? "1.5px solid rgba(212,0,122,0.55)"
          : "1.5px solid rgba(255,255,255,0.08)",
        WebkitTapHighlightColor: "transparent",
        touchAction: "manipulation",
      }}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <div className="p-4 flex items-start gap-3">
        {/* Radio indicator */}
        <div
          className="mt-0.5 flex-shrink-0 w-5 h-5 rounded-full flex items-center justify-center transition-all"
          style={{
            border: selected ? "2px solid #D4007A" : "2px solid rgba(255,255,255,0.22)",
            background: selected ? "rgba(212,0,122,0.12)" : "transparent",
          }}
          aria-hidden="true"
        >
          {selected && (
            <div className="w-2.5 h-2.5 rounded-full" style={{ background: "#D4007A" }} />
          )}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <p className="text-sm font-black text-white leading-tight break-words">{title}</p>
            <div className="flex-shrink-0 flex items-start leading-none">
              <span className="text-[10px] font-bold mt-[3px] text-white opacity-70">$</span>
              <span className="text-xl font-black text-white tracking-tight">
                {Math.floor(pkg.priceUsd)}
              </span>
            </div>
          </div>

          {/* Duration badge */}
          <span
            className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold"
            style={{
              background: selected
                ? "rgba(212,0,122,0.15)"
                : "rgba(255,255,255,0.07)",
              color: selected ? "rgba(212,0,122,0.90)" : "rgba(255,255,255,0.45)",
            }}
          >
            <svg viewBox="0 0 16 16" fill="none" className="w-3 h-3" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5" />
              <path d="M8 5v3l2 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            {pkg.durationMinutes} min
          </span>

          {/* Description */}
          {pkg.description && (
            <p
              className="mt-1.5 text-xs leading-relaxed break-words"
              style={{ color: "rgba(255,255,255,0.50)" }}
            >
              {pkg.description}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

interface PackagesSectionProps {
  packages: PublicBookingPackage[];
  selectedId: number | null;
  onSelect: (id: number | null) => void;
}

function PackagesSection({ packages, selectedId, onSelect }: PackagesSectionProps) {
  const active = packages.filter((p) => p.isActive);

  if (active.length === 0) {
    return (
      <section aria-label="Booking packages" className="px-4">
        <h2 className="text-sm font-black text-white mb-3 uppercase tracking-wide" style={{ fontSize: "11px", letterSpacing: "0.08em" }}>
          Sessions
        </h2>
        <div
          className="rounded-2xl p-6 text-center"
          style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)" }}
        >
          <p className="text-sm" style={{ color: "rgba(255,255,255,0.40)" }}>
            This creator is not offering calls right now.
          </p>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Booking packages" className="px-4">
      <h2 className="text-sm font-black text-white mb-3 uppercase tracking-wide" style={{ fontSize: "11px", letterSpacing: "0.08em" }}>
        Sessions
      </h2>
      <div
        role="radiogroup"
        aria-label="Choose a session"
        className="space-y-2.5"
      >
        {active.map((pkg) => (
          <PackageCard
            key={pkg.id}
            pkg={pkg}
            selected={selectedId === pkg.id}
            onSelect={() => onSelect(selectedId === pkg.id ? null : pkg.id)}
          />
        ))}
      </div>
    </section>
  );
}

// ─── Section 4: Schedule grid ─────────────────────────────────────────────────

interface ScheduleSectionProps {
  slots: PublicBookingSlot[];
  selectedPackageId: number | null;
  creatorDisplayName: string;
  onSlotTap: (slot: PublicBookingSlot) => void;
  holdingSlotId: number | null;
  noPackagesAvailable: boolean;
}

function ScheduleSection({
  slots,
  selectedPackageId,
  creatorDisplayName,
  onSlotTap,
  holdingSlotId,
  noPackagesAvailable,
}: ScheduleSectionProps) {
  const nowRef = useRef(new Date());

  // Build 7-day strip starting TODAY
  const days = useMemo(() => {
    nowRef.current = new Date();
    const result: Date[] = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(nowRef.current);
      d.setDate(d.getDate() + i);
      result.push(startOfLocalDay(d));
    }
    return result;
  }, [slots]);

  const [selectedDayIndex, setSelectedDayIndex] = useState(0);

  const selectedDay = days[selectedDayIndex];

  // Filter slots that belong to the selected day and are still in the future
  const visibleSlots = useMemo(() => {
    nowRef.current = new Date();
    return slots.filter((s) => {
      const start = parseDate(s.startUtc);
      return start > nowRef.current && isSameLocalDay(start, selectedDay);
    });
  }, [slots, selectedDay]);

  // Slots compatible with the selected package
  const compatibleSlotIds = useMemo(() => {
    if (selectedPackageId === null) return new Set<number>();
    return new Set(
      visibleSlots
        .filter((s) => s.packageId === null || s.packageId === selectedPackageId)
        .map((s) => s.id)
    );
  }, [visibleSlots, selectedPackageId]);

  // Group visible slots by hour label
  const slotsByHour = useMemo(() => {
    const groups = new Map<string, PublicBookingSlot[]>();
    for (const s of visibleSlots) {
      const start = parseDate(s.startUtc);
      const hourLabel = start.toLocaleTimeString("en-US", {
        hour: "numeric",
        hour12: true,
        timeZone: LOCAL_TZ,
      });
      if (!groups.has(hourLabel)) groups.set(hourLabel, []);
      groups.get(hourLabel)!.push(s);
    }
    return groups;
  }, [visibleSlots]);

  return (
    <section aria-label="Available time slots" className="px-4">
      <h2 className="text-sm font-black text-white mb-3 uppercase tracking-wide" style={{ fontSize: "11px", letterSpacing: "0.08em" }}>
        Schedule
      </h2>

      {/* Day strip */}
      <div
        className="flex gap-2 overflow-x-auto pb-1"
        style={{ scrollbarWidth: "none", WebkitOverflowScrolling: "touch" } as React.CSSProperties}
        role="tablist"
        aria-label="Select a day"
      >
        {days.map((day, i) => {
          const { dow, day: dayNum } = formatDayLabel(day);
          const isSelected = i === selectedDayIndex;
          // Count compatible slots on this day for the dot indicator
          const daySlots = slots.filter((s) => {
            const start = parseDate(s.startUtc);
            return start > nowRef.current && isSameLocalDay(start, day);
          });
          const hasSlots = daySlots.length > 0;

          return (
            <button
              key={i}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-label={`${dow} ${dayNum}${hasSlots ? `, ${daySlots.length} available` : ""}`}
              onClick={() => setSelectedDayIndex(i)}
              className="flex-shrink-0 flex flex-col items-center gap-0.5 rounded-xl transition-all min-w-[52px] min-h-[56px] justify-center px-1 py-2 focus-visible:outline-none"
              style={{
                background: isSelected
                  ? "linear-gradient(135deg, rgba(212,0,122,0.22), rgba(123,97,255,0.18))"
                  : "rgba(255,255,255,0.04)",
                border: isSelected
                  ? "1.5px solid rgba(212,0,122,0.50)"
                  : "1.5px solid rgba(255,255,255,0.08)",
              }}
            >
              <span
                className="text-[10px] font-semibold uppercase"
                style={{ color: isSelected ? "rgba(255,255,255,0.80)" : "rgba(255,255,255,0.40)" }}
              >
                {dow}
              </span>
              <span
                className="text-base font-black"
                style={{ color: isSelected ? "#ffffff" : "rgba(255,255,255,0.65)" }}
              >
                {dayNum}
              </span>
              {/* Availability dot */}
              <div
                className="w-1 h-1 rounded-full"
                style={{
                  background: hasSlots
                    ? isSelected
                      ? "#D4007A"
                      : "rgba(212,0,122,0.55)"
                    : "transparent",
                }}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>

      {/* Slots */}
      <div className="mt-4">
        {visibleSlots.length === 0 ? (
          <div
            className="rounded-2xl p-6 text-center"
            style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)" }}
          >
            <p className="text-sm" style={{ color: "rgba(255,255,255,0.40)" }}>
              No open times this day.
            </p>
            {selectedDayIndex < 6 && (
              <button
                type="button"
                onClick={() => setSelectedDayIndex((i) => Math.min(6, i + 1))}
                className="mt-3 text-xs underline underline-offset-2 transition-opacity hover:opacity-80 min-h-[44px] px-2 inline-flex items-center"
                style={{ color: "#D4007A" }}
              >
                Check the next day
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {Array.from(slotsByHour.entries()).map(([hourLabel, hourSlots]) => (
              <div key={hourLabel}>
                <p
                  className="text-[10px] font-semibold uppercase tracking-wide mb-1.5 px-0.5"
                  style={{ color: "rgba(255,255,255,0.30)" }}
                >
                  {hourLabel}
                </p>
                <div className="flex flex-wrap gap-2">
                  {hourSlots.map((slot) => {
                    const isCompatible = selectedPackageId === null || compatibleSlotIds.has(slot.id);
                    const isHolding = holdingSlotId === slot.id;

                    return (
                      <button
                        key={slot.id}
                        type="button"
                        disabled={!isCompatible}
                        aria-label={`${formatTime(parseDate(slot.startUtc))} — ${slot.durationMinutes} min${isCompatible ? "" : ", incompatible with selected session"}`}
                        onClick={() => isCompatible && onSlotTap(slot)}
                        className={cn(
                          "min-h-[44px] px-3 py-2 rounded-xl text-sm font-semibold transition-all focus-visible:outline-none",
                          isCompatible
                            ? "active:scale-[0.95]"
                            : "cursor-not-allowed"
                        )}
                        style={{
                          background: isCompatible
                            ? "rgba(255,255,255,0.07)"
                            : "rgba(255,255,255,0.03)",
                          border: isCompatible
                            ? "1px solid rgba(255,255,255,0.14)"
                            : "1px solid rgba(255,255,255,0.05)",
                          color: isCompatible
                            ? "rgba(255,255,255,0.90)"
                            : "rgba(255,255,255,0.22)",
                          opacity: isHolding ? 0.6 : 1,
                        }}
                      >
                        {isHolding ? (
                          <span className="flex items-center gap-1.5">
                            <Spinner size={14} />
                            {formatTime(parseDate(slot.startUtc))}
                          </span>
                        ) : (
                          formatTime(parseDate(slot.startUtc))
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* No-slots-this-week empty state */}
      {slots.length === 0 && (
        <div
          className="mt-4 rounded-2xl p-6 text-center"
          style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)" }}
        >
          <p className="text-sm" style={{ color: "rgba(255,255,255,0.40)" }}>
            No open times this week. Follow {creatorDisplayName} to get notified when new slots open.
          </p>
        </div>
      )}

      {/* Timezone hint */}
      <p className="mt-3 text-[10px] text-center" style={{ color: "rgba(255,255,255,0.28)" }}>
        All times in your local timezone ({LOCAL_TZ})
      </p>
    </section>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

type LoadState = "loading" | "error" | "ready";

export default function BookCreator() {
  const { handle } = useParams<{ handle: string }>();
  const navigate = useNavigate();
  const { isAuthenticated } = useAuth();

  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [creator, setCreator] = useState<PublicBookingCreator | null>(null);
  const [media, setMedia] = useState<PublicBookingMediaItem[]>([]);
  const [packages, setPackages] = useState<PublicBookingPackage[]>([]);
  const [slots, setSlots] = useState<PublicBookingSlot[]>([]);

  const [selectedPkgId, setSelectedPkgId] = useState<number | null>(null);
  const [holdingSlotId, setHoldingSlotId] = useState<number | null>(null);
  const [inlineToast, setInlineToast] = useState<string | null>(null);

  // Allow landscape orientation (globals.css hides content in landscape on mobile)
  useEffect(() => {
    document.body.classList.add("allow-landscape");
    return () => document.body.classList.remove("allow-landscape");
  }, []);

  const fetchInfo = useCallback(() => {
    if (!handle) {
      setErrorMsg("Creator not found.");
      setLoadState("error");
      return;
    }
    setLoadState("loading");
    setErrorMsg(null);
    getPublicCreatorBookingInfo(handle)
      .then((res) => {
        if (!res.success) {
          setErrorMsg("Creator not found.");
          setLoadState("error");
          return;
        }
        setCreator(res.creator);
        setMedia(res.media ?? []);
        setPackages(res.packages ?? []);
        setSlots(res.slots ?? []);
        setLoadState("ready");
      })
      .catch((err: any) => {
        setErrorMsg(err?.response?.data?.message ?? err?.message ?? 'Could not load this booking page. Please try again.');
        setLoadState("error");
      });
  }, [handle]);

  useEffect(() => {
    fetchInfo();
  }, [fetchInfo]);

  const handleSlotTap = useCallback(
    async (slot: PublicBookingSlot) => {
      if (!isAuthenticated) {
        // Store intent so we can restore it after login
        sessionStorage.setItem('pnptv:pending_booking', JSON.stringify({
          creatorHandle: creator?.username,
          pkgId: selectedPkgId,
          slotId: slot.id,
        }));
        navigate('/login?return=' + encodeURIComponent(window.location.pathname + window.location.search));
        return;
      }
      if (!selectedPkgId) return;
      setHoldingSlotId(slot.id);
      try {
        const hold = await holdSlot(slot.id, selectedPkgId);
        const selectedPkg = packages.find((p) => p.id === selectedPkgId);
        const intent = {
          creatorId: creator?.id ?? "",
          packageId: String(selectedPkgId),
          packageLabel: selectedPkg?.title ?? `${selectedPkg?.durationMinutes ?? ""}-min call`,
          priceUsd: selectedPkg?.priceUsd ?? 0,
          creatorName: creator?.displayName ?? "",
          creatorHandle: creator?.username ?? "",
          startAt: hold.slot.startUtc,
          endAt: hold.slot.endUtc,
          clientNotes: null,
          slotId: slot.id,
          holdToken: hold.holdToken,
          holdExpiresAt: hold.holdExpiresAt,
        };
        try { sessionStorage.setItem("pnptv:call_intent", JSON.stringify(intent)); }
        catch (_) { /* storage blocked — Checkout will show an error */ }
        setHoldingSlotId(null);
        navigate(`/checkout?type=call&return=/book-a-call/confirm`);
      } catch (err: unknown) {
        setHoldingSlotId(null);
        // Detect 409 conflict
        const status = (err as { status?: number })?.status;
        if (status === 409) {
          setInlineToast("That time was just taken. Pick another.");
          fetchInfo(); // refetch to remove the taken slot
        } else {
          setInlineToast("Something went wrong. Please try again.");
        }
      }
    },
    [selectedPkgId, creator, navigate, fetchInfo, packages, isAuthenticated]
  );

  const noPackagesAvailable = packages.filter((p) => p.isActive).length === 0;

  // ── Loading skeleton ─────────────────────────────────────────────────────────
  if (loadState === "loading") {
    return (
      <div
        className="min-h-dvh"
        style={{ background: "#121212" }}
        aria-busy="true"
        aria-label="Loading booking page"
      >
        {/* Cover skeleton */}
        <div className="h-[180px] animate-pulse" style={{ background: "rgba(255,255,255,0.06)" }} />
        {/* Avatar + name skeleton */}
        <div className="px-4 py-4 flex items-end gap-3" style={{ marginTop: "-40px" }}>
          <div
            className="w-[72px] h-[72px] rounded-full animate-pulse flex-shrink-0"
            style={{ background: "rgba(255,255,255,0.09)" }}
          />
          <div className="flex-1 space-y-2 pb-1">
            <div className="h-5 w-36 rounded-lg animate-pulse" style={{ background: "rgba(255,255,255,0.09)" }} />
            <div className="h-3 w-24 rounded-lg animate-pulse" style={{ background: "rgba(255,255,255,0.06)" }} />
          </div>
        </div>
        <div className="px-4 mt-2 space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div
              key={i}
              className="h-20 rounded-2xl animate-pulse"
              style={{ background: "rgba(255,255,255,0.05)" }}
            />
          ))}
        </div>
      </div>
    );
  }

  // ── Error state ───────────────────────────────────────────────────────────────
  if (loadState === "error" || !creator) {
    return (
      <div
        className="min-h-dvh flex flex-col items-center justify-center gap-4 px-6 text-center"
        style={{ background: "#121212" }}
      >
        <div
          className="w-12 h-12 rounded-full flex items-center justify-center"
          style={{ background: "rgba(255,69,58,0.12)" }}
        >
          <svg
            className="w-5 h-5"
            style={{ color: "#FF453A" }}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
            aria-hidden="true"
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
          </svg>
        </div>
        <p className="text-sm font-semibold text-white">
          {errorMsg ?? "Creator not found."}
        </p>
        <div className="flex gap-3">
          <button
            type="button"
            onClick={fetchInfo}
            className="min-h-[44px] px-4 rounded-xl text-sm font-bold text-white transition-opacity hover:opacity-90 active:scale-[0.98]"
            style={{ background: "linear-gradient(135deg, #D4007A, #7B61FF)" }}
          >
            Try again
          </button>
          <button
            type="button"
            onClick={() => navigate("/")}
            className="min-h-[44px] px-4 rounded-xl text-sm font-semibold transition-opacity hover:opacity-80 active:scale-[0.98]"
            style={{
              background: "rgba(255,255,255,0.06)",
              border: "1px solid rgba(255,255,255,0.12)",
              color: "rgba(255,255,255,0.65)",
            }}
          >
            Back to PNPtv
          </button>
        </div>
      </div>
    );
  }

  // ── Ready ─────────────────────────────────────────────────────────────────────
  const ogDescription = creator.bookingIntro ?? creator.bio ?? `Book a private video call with ${creator.displayName} on PNPtv!`;

  return (
    <>
      <Helmet>
        <title>Book a Call with {creator.displayName} — PNPtv!</title>
        <meta name="description" content={ogDescription} />
        <meta property="og:title" content={`Book a Call with ${creator.displayName} — PNPtv!`} />
        <meta property="og:description" content={ogDescription} />
        {creator.photoUrl && <meta property="og:image" content={creator.photoUrl} />}
        <meta property="og:type" content="website" />
      </Helmet>

      {/* Pulsing green dot keyframe — injected once per page mount */}
      <style>{`
        @keyframes booking-accepting-pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.5; transform: scale(0.75); }
        }
      `}</style>

      <div
        className="min-h-dvh"
        style={{ background: "#121212" }}
      >
        {/* Package selection prompt — sticky at top when a package needs to be chosen */}
        {selectedPkgId === null && !noPackagesAvailable && slots.length > 0 && (
          <div
            className="sticky top-0 z-10 px-4 py-2.5 text-center text-xs font-semibold"
            style={{
              background: "rgba(18,18,18,0.92)",
              backdropFilter: "blur(12px)",
              borderBottom: "1px solid rgba(255,255,255,0.07)",
              color: "rgba(255,255,255,0.45)",
            }}
            aria-live="polite"
          >
            Select a session below to see available times
          </div>
        )}

        {/* ── 1. Header ───────────────────────────────────────────────── */}
        <BookingHeader creator={creator} />

        {/* ── Sections with consistent vertical rhythm ──────────────── */}
        <div className="max-w-2xl mx-auto space-y-8 pb-20 mt-2">
          {/* ── 2. Media grid ─────────────────────────────────────────── */}
          <MediaGrid items={media} />

          {/* ── 3. Packages ──────────────────────────────────────────── */}
          <PackagesSection
            packages={packages}
            selectedId={selectedPkgId}
            onSelect={setSelectedPkgId}
          />

          {/* ── 4. Schedule grid ─────────────────────────────────────── */}
          {!noPackagesAvailable && (
            <ScheduleSection
              slots={slots}
              selectedPackageId={selectedPkgId}
              creatorDisplayName={creator.displayName}
              onSlotTap={handleSlotTap}
              holdingSlotId={holdingSlotId}
              noPackagesAvailable={noPackagesAvailable}
            />
          )}

          {/* Select package CTA — appears after schedule when nothing is selected */}
          {selectedPkgId === null && !noPackagesAvailable && slots.length > 0 && (
            <p
              className="px-4 text-xs text-center"
              style={{ color: "rgba(255,255,255,0.28)" }}
            >
              Choose a session above to unlock available times.
            </p>
          )}

          {/* Footer */}
          <div className="px-4 pb-2 text-center space-y-1">
            <p className="text-[10px]" style={{ color: "rgba(255,255,255,0.22)" }}>
              Powered by PNPtv! · Secure booking
            </p>
            <a
              href="/"
              className="text-[10px] underline underline-offset-2 transition-opacity hover:opacity-80"
              style={{ color: "rgba(212,0,122,0.55)" }}
            >
              pnptv.app
            </a>
          </div>
        </div>
      </div>

      {/* Page-local inline toast (slot conflict / errors) */}
      {inlineToast && (
        <InlineToast
          message={inlineToast}
          onDismiss={() => setInlineToast(null)}
        />
      )}
    </>
  );
}
