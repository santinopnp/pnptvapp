/**
 * CreatorTimeSlotGrid
 *
 * Week-view slot editor. Shows 7 columns (Mon–Sun) × 15-min cells from
 * 00:00 → 23:45. Creator taps a cell to toggle it open/closed. Cells with
 * status 'held' or 'booked' are non-interactive with a tooltip.
 *
 * Mobile fallback: at <640 px shows a single-day column with a day-picker
 * header instead of the 7-col grid.
 */

import React, {
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
} from "react";
import { ChevronLeft, ChevronRight, RefreshCw, Save, AlertCircle } from "lucide-react";
import {
  getCreatorTimeSlots,
  upsertCreatorTimeSlots,
  prefillTimeSlotsFromPattern,
  type CreatorTimeSlot,
} from "@/lib/api";

// ── Constants ──────────────────────────────────────────────────────────────────

/** All 15-min slot labels for a full day: "00:00" … "23:45" */
const ALL_SLOT_LABELS: string[] = Array.from({ length: 96 }, (_, i) => {
  const h = Math.floor(i / 4);
  const m = (i % 4) * 15;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
});

/** Mon=0 … Sun=6 (ISO week order) */
const DAY_LABELS_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Returns the Monday of the ISO week containing `date`. */
function isoWeekMonday(date: Date): Date {
  const d = new Date(date);
  const day = d.getDay(); // 0=Sun, 1=Mon, …
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Advance a date by `days` days, returning a new Date. */
function addDays(d: Date, days: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + days);
  return r;
}

/** Format a Date as a short "Nov 18" label. */
function formatDayLabel(d: Date): string {
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Format a Date as an ISO 8601 date string "YYYY-MM-DD". */
function toDateStr(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Build an ISO start-UTC string for a given day + slot label (HH:MM),
 * treating the label as being in `timezone`.
 * Falls back to interpreting as local time if the Intl approach is unavailable.
 */
function slotToUtc(dayDate: Date, slotLabel: string, timezone: string): string {
  const [hStr, mStr] = slotLabel.split(":");
  const h = Number(hStr);
  const m = Number(mStr);
  // Build a wall-clock instant in the creator's tz
  const year = dayDate.getFullYear();
  const month = dayDate.getMonth();
  const day = dayDate.getDate();
  try {
    // Reconstruct via Intl — works in all modern engines
    const local = new Date(year, month, day, h, m, 0, 0);
    // Offset = how many ms the local tz is ahead of UTC
    const utcMs = local.getTime() - tzOffsetMs(local, timezone);
    return new Date(utcMs).toISOString();
  } catch {
    return new Date(year, month, day, h, m).toISOString();
  }
}

/** Returns the UTC offset (in ms) of `date` expressed in `timezone`. */
function tzOffsetMs(date: Date, timezone: string): number {
  try {
    const utcStr = date.toLocaleString("en-US", { timeZone: "UTC" });
    const tzStr  = date.toLocaleString("en-US", { timeZone: timezone });
    return new Date(tzStr).getTime() - new Date(utcStr).getTime();
  } catch {
    return 0;
  }
}

/**
 * Convert a UTC ISO string back to "HH:MM" wall-clock label in `timezone`.
 * Used to index server-returned slots back onto grid cells.
 */
function utcToSlotLabel(utcIso: string, timezone: string): string {
  try {
    return new Date(utcIso).toLocaleString("en-US", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).replace(/^24/, "00"); // normalize 24:mm → 00:mm edge case
  } catch {
    return new Date(utcIso).toISOString().slice(11, 16);
  }
}

/** Returns a "YYYY-MM-DD HH:MM" key for a slot cell. */
function cellKey(dateStr: string, slotLabel: string): string {
  return `${dateStr}:${slotLabel}`;
}

// ── Types ──────────────────────────────────────────────────────────────────────

type SlotMap = Map<string, CreatorTimeSlot>; // key = cellKey(dateStr, slotLabel)
type OpenSet = Set<string>;                   // set of open cellKeys (creator-toggled)

// ── Main component ─────────────────────────────────────────────────────────────

interface CreatorTimeSlotGridProps {
  /** Creator's preferred timezone (e.g. "America/Bogota"). Falls back to browser local. */
  timezone: string;
}

export function CreatorTimeSlotGrid({ timezone: tzProp }: CreatorTimeSlotGridProps) {
  const tz = useMemo(() => {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tzProp });
      return tzProp;
    } catch {
      return Intl.DateTimeFormat().resolvedOptions().timeZone;
    }
  }, [tzProp]);

  // Week offset: 0 = current week, 1 = next week, …
  const [weekOffset, setWeekOffset] = useState(0);
  const weekMonday = useMemo(
    () => addDays(isoWeekMonday(new Date()), weekOffset * 7),
    [weekOffset]
  );

  // Server-fetched slots for this week: keyed by cellKey
  const [slotMap, setSlotMap] = useState<SlotMap>(new Map());
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Dirty tracking: creator-toggled open cells
  const [openSet, setOpenSet] = useState<OpenSet>(new Set());
  const isDirty = openSet.size > 0;

  // Save state
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState(false);

  // Prefill state
  const [prefilling, setPrefilling] = useState(false);
  const [prefillMsg, setPrefillMsg] = useState<string | null>(null);

  // Mobile: single-day picker (Mon=0…Sun=6)
  const [mobileDay, setMobileDay] = useState<number>(() => {
    const today = new Date().getDay();
    return today === 0 ? 6 : today - 1; // convert Sun=0 → 6, Mon=1 → 0
  });

  const latestFetchRef = useRef(0);

  // ── Fetch ────────────────────────────────────────────────────────────────────

  const fetchSlots = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    const fetchId = ++latestFetchRef.current;
    const from = weekMonday.toISOString();
    const to   = addDays(weekMonday, 7).toISOString();
    try {
      const { slots } = await getCreatorTimeSlots(from, to);
      if (fetchId !== latestFetchRef.current) return;
      const map: SlotMap = new Map();
      for (const slot of slots) {
        const dayDate = new Date(slot.startUtc);
        const dateStr = toDateStr(dayDate);
        const label   = utcToSlotLabel(slot.startUtc, tz);
        map.set(cellKey(dateStr, label), slot);
      }
      setSlotMap(map);
      setOpenSet(new Set()); // clear local dirty state on fresh fetch
    } catch (err) {
      if (fetchId !== latestFetchRef.current) return;
      setFetchError(err instanceof Error ? err.message : "Could not load your time slots. Please try again.");
    } finally {
      if (fetchId === latestFetchRef.current) setLoading(false);
    }
  }, [weekMonday, tz]);

  useEffect(() => {
    fetchSlots();
  }, [fetchSlots]);

  // ── Derived: days for the displayed week ─────────────────────────────────────

  const weekDays = useMemo(
    () => Array.from({ length: 7 }, (_, i) => addDays(weekMonday, i)),
    [weekMonday]
  );

  // ── Cell toggle ───────────────────────────────────────────────────────────────

  const handleCellToggle = useCallback(
    (dateStr: string, slotLabel: string) => {
      const key = cellKey(dateStr, slotLabel);
      const existing = slotMap.get(key);
      // Non-open server slots are locked
      if (existing && existing.status !== "open") return;
      setOpenSet((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
      setSaveSuccess(false);
      setSaveError(null);
    },
    [slotMap]
  );

  // ── Save ──────────────────────────────────────────────────────────────────────

  const handleSave = useCallback(async () => {
    if (!isDirty || saving) return;
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(false);
    // Build the full set of open cells for this week:
    // server-confirmed open slots + newly toggled cells (minus cells that were
    // open on server but creator un-toggled, which removes them from openSet).
    const slotsToUpsert: Array<{ startUtc: string; endUtc: string }> = [];
    for (const key of openSet) {
      const [dateStr, label] = key.split(":") as [string, string];
      const dayDate = new Date(dateStr);
      const startUtc = slotToUtc(dayDate, label, tz);
      const [hStr, mStr] = label.split(":");
      const endLabel = (() => {
        const totalMins = Number(hStr) * 60 + Number(mStr) + 15;
        const eh = Math.floor(totalMins / 60) % 24;
        const em = totalMins % 60;
        return `${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;
      })();
      const endUtc = slotToUtc(dayDate, endLabel, tz);
      slotsToUpsert.push({ startUtc, endUtc });
    }
    try {
      const windowFrom = weekMonday.toISOString();
      const windowTo   = addDays(weekMonday, 7).toISOString();
      await upsertCreatorTimeSlots(slotsToUpsert, { from: windowFrom, to: windowTo });
      setSaveSuccess(true);
      await fetchSlots();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Save failed. Please try again.");
    } finally {
      setSaving(false);
    }
  }, [isDirty, saving, openSet, tz, fetchSlots, weekMonday]);

  // ── Prefill ───────────────────────────────────────────────────────────────────

  const handlePrefill = useCallback(async () => {
    if (prefilling) return;
    setPrefilling(true);
    setPrefillMsg(null);
    try {
      const res = await prefillTimeSlotsFromPattern(4);
      setPrefillMsg(`${res.created} slot${res.created !== 1 ? "s" : ""} created from your recurring pattern.`);
      await fetchSlots();
    } catch (err) {
      setPrefillMsg(err instanceof Error ? err.message : "Could not prefill slots. Please try again.");
    } finally {
      setPrefilling(false);
    }
  }, [prefilling, fetchSlots]);

  // ── Render helpers ────────────────────────────────────────────────────────────

  /** Cell appearance for a given (dateStr, slotLabel) pair. */
  function cellProps(dateStr: string, slotLabel: string): {
    bg: string;
    interactive: boolean;
    tooltip: string | null;
    isOpen: boolean;
  } {
    const key = cellKey(dateStr, slotLabel);
    const slot = slotMap.get(key);
    const dirtyOpen = openSet.has(key);

    if (slot && slot.status === "booked") {
      return { bg: "rgba(212,0,122,0.45)", interactive: false, tooltip: "Booked", isOpen: false };
    }
    if (slot && slot.status === "held") {
      return { bg: "rgba(255,159,10,0.4)", interactive: false, tooltip: "On hold", isOpen: false };
    }
    // dirtyOpen acts as a toggle: if the creator has tapped this cell, flip
    // whatever the server says. If they haven't tapped it, use the server state.
    const serverOpen = slot?.status === "open";
    const effectiveOpen = dirtyOpen ? !serverOpen : serverOpen;

    if (effectiveOpen) {
      return {
        bg: "rgba(94,209,196,0.35)",
        interactive: true,
        tooltip: null,
        isOpen: true,
      };
    }
    return { bg: "rgba(255,255,255,0.03)", interactive: true, tooltip: null, isOpen: false };
  }

  // ── Skeleton ──────────────────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="space-y-3" aria-busy="true" aria-label="Loading time slots">
        <div className="flex gap-2">
          <div className="h-8 w-32 rounded-lg animate-pulse" style={{ background: "rgba(255,255,255,0.06)" }} />
          <div className="h-8 w-32 rounded-lg animate-pulse" style={{ background: "rgba(255,255,255,0.06)" }} />
        </div>
        <div className="rounded-xl overflow-hidden" style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.07)" }}>
          {/* Fake column header */}
          <div className="grid gap-px" style={{ gridTemplateColumns: "3rem repeat(7, 1fr)", background: "rgba(255,255,255,0.07)" }}>
            <div className="h-8" />
            {Array.from({ length: 7 }).map((_, i) => (
              <div key={i} className="h-8 animate-pulse" style={{ background: "rgba(255,255,255,0.05)" }} />
            ))}
          </div>
          {/* Fake rows */}
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="grid gap-px" style={{ gridTemplateColumns: "3rem repeat(7, 1fr)" }}>
              <div className="h-5" />
              {Array.from({ length: 7 }).map((_, j) => (
                <div key={j} className="h-5 animate-pulse" style={{ background: "rgba(255,255,255,0.03)" }} />
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ── Error ─────────────────────────────────────────────────────────────────────

  if (fetchError) {
    return (
      <div
        className="flex flex-col items-center gap-3 py-10 text-center"
        style={{ color: "rgba(255,255,255,0.55)" }}
      >
        <AlertCircle className="w-7 h-7" style={{ color: "#FF453A" }} aria-hidden="true" />
        <p className="text-sm">{fetchError}</p>
        <button
          onClick={fetchSlots}
          className="px-4 py-2 rounded-lg text-xs font-semibold text-white transition-opacity hover:opacity-80 active:opacity-60"
          style={{ background: "rgba(255,255,255,0.1)", border: "1px solid rgba(255,255,255,0.15)" }}
        >
          Try again
        </button>
      </div>
    );
  }

  // ── Shared: toolbar ───────────────────────────────────────────────────────────

  const toolbar = (
    <div className="flex flex-wrap items-center gap-2 mb-3">
      {/* Week navigator */}
      <div className="flex items-center gap-1 mr-auto">
        <button
          onClick={() => setWeekOffset((w) => w - 1)}
          className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors hover:bg-white/10 active:scale-95"
          style={{ color: "rgba(255,255,255,0.65)" }}
          aria-label="Previous week"
        >
          <ChevronLeft className="w-4 h-4" aria-hidden="true" />
        </button>
        <span className="text-xs font-semibold text-white px-1 select-none whitespace-nowrap">
          {formatDayLabel(weekMonday)} – {formatDayLabel(addDays(weekMonday, 6))}
        </span>
        <button
          onClick={() => setWeekOffset((w) => w + 1)}
          className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors hover:bg-white/10 active:scale-95"
          style={{ color: "rgba(255,255,255,0.65)" }}
          aria-label="Next week"
        >
          <ChevronRight className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {/* Prefill */}
      <button
        onClick={handlePrefill}
        disabled={prefilling}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all disabled:opacity-40 hover:opacity-80 active:scale-[0.97]"
        style={{ background: "rgba(255,255,255,0.07)", color: "rgba(255,255,255,0.75)", border: "1px solid rgba(255,255,255,0.1)" }}
      >
        <RefreshCw className={`w-3.5 h-3.5 ${prefilling ? "animate-spin" : ""}`} aria-hidden="true" />
        Prefill from pattern
      </button>

      {/* Save */}
      <button
        onClick={handleSave}
        disabled={!isDirty || saving}
        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all disabled:opacity-40 hover:opacity-90 active:scale-[0.97]"
        style={{ background: isDirty ? "linear-gradient(135deg, #D4007A, #E69138)" : "rgba(255,255,255,0.07)", color: "#fff" }}
      >
        <Save className="w-3.5 h-3.5" aria-hidden="true" />
        {saving ? "Saving…" : "Save changes"}
      </button>
    </div>
  );

  // ── Feedback strip ────────────────────────────────────────────────────────────

  const feedbackStrip = (
    <>
      {prefillMsg && (
        <div
          role="status"
          aria-live="polite"
          className="mb-2 px-3 py-2 rounded-lg text-xs"
          style={{ background: "rgba(94,209,196,0.1)", color: "#5ED1C4", border: "1px solid rgba(94,209,196,0.2)" }}
        >
          {prefillMsg}
        </div>
      )}
      {saveSuccess && (
        <div
          role="status"
          aria-live="polite"
          className="mb-2 px-3 py-2 rounded-lg text-xs"
          style={{ background: "rgba(94,209,196,0.1)", color: "#5ED1C4", border: "1px solid rgba(94,209,196,0.2)" }}
        >
          Slots saved.
        </div>
      )}
      {saveError && (
        <div
          role="alert"
          aria-live="assertive"
          className="mb-2 flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-red-300"
          style={{ background: "rgba(239,68,68,0.1)" }}
        >
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
          {saveError}
        </div>
      )}
    </>
  );

  // ── Legend ────────────────────────────────────────────────────────────────────

  const legend = (
    <div className="flex flex-wrap items-center gap-3 mt-2 mb-1">
      {[
        { color: "rgba(94,209,196,0.5)",  label: "Open" },
        { color: "rgba(255,159,10,0.5)",  label: "On hold" },
        { color: "rgba(212,0,122,0.55)",  label: "Booked" },
      ].map(({ color, label }) => (
        <div key={label} className="flex items-center gap-1.5">
          <span
            className="inline-block w-3 h-3 rounded-sm flex-shrink-0"
            style={{ background: color }}
            aria-hidden="true"
          />
          <span className="text-[11px]" style={{ color: "rgba(255,255,255,0.45)" }}>{label}</span>
        </div>
      ))}
    </div>
  );

  // ── Mobile: single-day view ───────────────────────────────────────────────────

  const mobileView = (
    <div className="sm:hidden">
      {toolbar}
      {feedbackStrip}

      {/* Day picker */}
      <div
        className="flex overflow-x-auto gap-1 pb-1 mb-3"
        style={{ scrollbarWidth: "none" }}
        role="tablist"
        aria-label="Pick a day"
      >
        {weekDays.map((d, idx) => {
          const isActive = idx === mobileDay;
          return (
            <button
              key={idx}
              role="tab"
              aria-selected={isActive}
              onClick={() => setMobileDay(idx)}
              className="flex-shrink-0 flex flex-col items-center gap-0.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors min-w-[48px]"
              style={
                isActive
                  ? { background: "linear-gradient(135deg, #D4007A, #E69138)", color: "#fff" }
                  : { background: "rgba(255,255,255,0.05)", color: "rgba(255,255,255,0.5)", border: "1px solid rgba(255,255,255,0.08)" }
              }
            >
              <span>{DAY_LABELS_SHORT[idx]}</span>
              <span className="text-[10px] opacity-70">{formatDayLabel(d)}</span>
            </button>
          );
        })}
      </div>

      {/* Single-day column */}
      <div
        className="rounded-xl overflow-hidden"
        style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.07)" }}
        role="grid"
        aria-label={`Time slots for ${DAY_LABELS_SHORT[mobileDay]}`}
      >
        {ALL_SLOT_LABELS.map((label) => {
          const dateStr = toDateStr(weekDays[mobileDay]);
          const { bg, interactive, tooltip, isOpen } = cellProps(dateStr, label);
          return (
            <div
              key={label}
              role="gridcell"
              aria-label={`${label} — ${isOpen ? "open" : tooltip ?? "closed"}`}
              onClick={interactive ? () => handleCellToggle(dateStr, label) : undefined}
              title={tooltip ?? undefined}
              className="flex items-center gap-3 px-3 transition-colors"
              style={{
                height: "32px",
                cursor: interactive ? "pointer" : "default",
                borderBottom: "1px solid rgba(255,255,255,0.04)",
              }}
            >
              <span
                className="text-[11px] w-10 flex-shrink-0 select-none"
                style={{ color: "rgba(255,255,255,0.35)" }}
              >
                {label}
              </span>
              <div
                className="flex-1 rounded-sm transition-colors"
                style={{ height: "20px", background: bg }}
              />
            </div>
          );
        })}
      </div>

      {legend}
    </div>
  );

  // ── Desktop: 7-col grid ───────────────────────────────────────────────────────

  const desktopView = (
    <div className="hidden sm:block">
      {toolbar}
      {feedbackStrip}

      <div
        className="rounded-xl overflow-auto"
        style={{
          border: "1px solid rgba(255,255,255,0.07)",
          maxHeight: "520px",
          background: "rgba(255,255,255,0.02)",
        }}
        role="grid"
        aria-label="Weekly time slot grid"
      >
        {/* Sticky header row */}
        <div
          className="sticky top-0 z-10 grid gap-px"
          style={{
            gridTemplateColumns: "2.75rem repeat(7, 1fr)",
            background: "rgba(20,20,20,0.95)",
            backdropFilter: "blur(8px)",
            borderBottom: "1px solid rgba(255,255,255,0.1)",
          }}
          role="row"
        >
          <div role="columnheader" aria-label="Time" style={{ height: "36px" }} />
          {weekDays.map((d, idx) => (
            <div
              key={idx}
              role="columnheader"
              className="flex flex-col items-center justify-center py-1"
              style={{ height: "36px" }}
            >
              <span className="text-[11px] font-bold text-white">{DAY_LABELS_SHORT[idx]}</span>
              <span className="text-[9px]" style={{ color: "rgba(255,255,255,0.35)" }}>
                {formatDayLabel(d)}
              </span>
            </div>
          ))}
        </div>

        {/* Slot rows */}
        {ALL_SLOT_LABELS.map((label) => {
          const showLabel = label.endsWith(":00");
          return (
            <div
              key={label}
              role="row"
              className="grid gap-px"
              style={{
                gridTemplateColumns: "2.75rem repeat(7, 1fr)",
                borderBottom: showLabel
                  ? "1px solid rgba(255,255,255,0.07)"
                  : "1px solid rgba(255,255,255,0.025)",
              }}
            >
              {/* Time label — only on :00 marks */}
              <div
                role="rowheader"
                className="flex items-start justify-end pr-2 pt-0.5 select-none"
                style={{ height: "14px" }}
              >
                {showLabel && (
                  <span
                    className="text-[9px]"
                    style={{ color: "rgba(255,255,255,0.3)", lineHeight: 1 }}
                  >
                    {label}
                  </span>
                )}
              </div>

              {/* One cell per day */}
              {weekDays.map((d, dIdx) => {
                const dateStr = toDateStr(d);
                const { bg, interactive, tooltip, isOpen } = cellProps(dateStr, label);
                return (
                  <div
                    key={dIdx}
                    role="gridcell"
                    aria-label={`${DAY_LABELS_SHORT[dIdx]} ${label} — ${isOpen ? "open" : tooltip ?? "closed"}`}
                    onClick={interactive ? () => handleCellToggle(dateStr, label) : undefined}
                    title={tooltip ?? undefined}
                    className="transition-colors"
                    style={{
                      height: "14px",
                      background: bg,
                      cursor: interactive ? "pointer" : "not-allowed",
                    }}
                  />
                );
              })}
            </div>
          );
        })}
      </div>

      {legend}
    </div>
  );

  return (
    <div>
      {mobileView}
      {desktopView}
    </div>
  );
}
