import React, { createContext, useCallback, useContext, useState } from "react";

export interface MiniPlayerVideo {
  src: string;
  poster?: string | null;
  title?: string;
  channelHandle?: string;
  channelId?: number;
  videoId?: number;
  currentTime?: number;
}

interface MiniPlayerCtx {
  miniVideo: MiniPlayerVideo | null;
  openMiniPlayer: (v: MiniPlayerVideo) => void;
  closeMiniPlayer: () => void;
}

const Ctx = createContext<MiniPlayerCtx | null>(null);

export function MiniPlayerProvider({ children }: { children: React.ReactNode }) {
  const [miniVideo, setMiniVideo] = useState<MiniPlayerVideo | null>(null);
  const openMiniPlayer = useCallback((v: MiniPlayerVideo) => setMiniVideo(v), []);
  const closeMiniPlayer = useCallback(() => setMiniVideo(null), []);
  return <Ctx.Provider value={{ miniVideo, openMiniPlayer, closeMiniPlayer }}>{children}</Ctx.Provider>;
}

export function useMiniPlayer() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useMiniPlayer must be used within MiniPlayerProvider");
  return ctx;
}
