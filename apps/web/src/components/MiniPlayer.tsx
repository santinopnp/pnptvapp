import React, { useEffect, useRef } from "react";
import Hls from "hls.js";
import { useMiniPlayer } from "@/context/MiniPlayerContext";
import { Link } from "react-router-dom";

export function MiniPlayer() {
  const { miniVideo, closeMiniPlayer } = useMiniPlayer();
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !miniVideo?.src) return;

    // Destroy any existing HLS instance before setting up a new one
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const startTime = miniVideo.currentTime ?? 0;

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = miniVideo.src;
      video.currentTime = startTime;
      video.play().catch(() => {});
      return;
    }

    if (Hls.isSupported()) {
      const hls = new Hls({ enableWorker: true });
      hls.loadSource(miniVideo.src);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.currentTime = startTime;
        video.play().catch(() => {});
      });
      hlsRef.current = hls;
      return () => {
        hls.destroy();
        hlsRef.current = null;
      };
    }
  }, [miniVideo?.src]);

  if (!miniVideo) return null;

  return (
    <div
      className="fixed bottom-20 right-4 z-[9990] rounded-xl overflow-hidden shadow-2xl"
      style={{ width: 288, border: "1px solid rgba(212,0,122,0.3)", background: "#000" }}
    >
      <video
        ref={videoRef}
        className="w-full block"
        style={{ height: 162 }}
        playsInline
        muted={false}
      />
      {/* Title bar */}
      <div
        className="flex items-center justify-between gap-2 px-2 py-1.5"
        style={{ background: "rgba(10,10,20,0.95)" }}
      >
        <span className="text-xs text-white/80 truncate flex-1 leading-tight">
          {miniVideo.title || "Video"}
        </span>
        <div className="flex items-center gap-1 flex-shrink-0">
          {miniVideo.channelHandle && (
            <Link
              to={`/c/${miniVideo.channelHandle}`}
              className="text-[10px] text-pnp-accent font-semibold hover:underline"
              onClick={closeMiniPlayer}
            >
              Expand
            </Link>
          )}
          <button
            type="button"
            onClick={closeMiniPlayer}
            className="w-5 h-5 flex items-center justify-center rounded-full hover:bg-white/10 text-white/50 hover:text-white transition-colors"
            aria-label="Close mini player"
          >
            <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
              <path d="M6.28 5.22a.75.75 0 00-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 101.06 1.06L10 11.06l3.72 3.72a.75.75 0 101.06-1.06L11.06 10l3.72-3.72a.75.75 0 00-1.06-1.06L10 8.94 6.28 5.22z" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
