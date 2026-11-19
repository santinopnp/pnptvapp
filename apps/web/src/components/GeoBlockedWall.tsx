/**
 * GeoBlockedWall — inline content-area replacement when the backend returns
 * HTTP 451 with { error: 'geo_blocked' } for a creator-specific geo-block.
 *
 * This is NOT the platform-wide /blocked-jurisdiction page. It renders inside
 * the existing page layout (profile, channel, post) replacing only the content
 * area, so the user can still navigate away normally.
 */

import React from "react";

export function GeoBlockedWall() {
  return (
    <div
      className="min-h-[60vh] flex flex-col items-center justify-center gap-3 px-6 text-center"
      role="main"
      aria-label="Content unavailable in your region"
    >
      {/* Globe icon */}
      <svg
        xmlns="http://www.w3.org/2000/svg"
        className="w-10 h-10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ color: "rgba(255,255,255,0.20)" }}
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="2" y1="12" x2="22" y2="12" />
        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>

      <h2 className="text-xl font-semibold text-white">Not available in your region</h2>

      <p className="text-sm max-w-xs" style={{ color: "rgba(255,255,255,0.50)" }}>
        This creator's content isn't available in your location.
      </p>

      <button
        type="button"
        onClick={() => window.history.back()}
        className="mt-2 text-sm transition-colors duration-150 text-white/30 hover:text-white/60"
      >
        &larr; Go back
      </button>
    </div>
  );
}
