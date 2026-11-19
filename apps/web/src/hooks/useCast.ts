/**
 * useCast — singleton Google Cast SDK integration.
 *
 * The Cast SDK is loaded via a <script> tag in index.html and calls
 * window.__onGCastApiAvailable once ready. We set that callback at module
 * load time (not inside a React effect) so only one initialisation happens
 * regardless of how many VideoPlayer instances are mounted.
 *
 * castVideo() sends an HLS stream to the active Cast session, opening the
 * device picker first if no session exists.
 */

import { useState, useEffect, useCallback } from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyWin = Window & Record<string, any>;

let _castReady = false;
let _listeners: Array<(ready: boolean) => void> = [];

function _notify(ready: boolean) {
  _castReady = ready;
  _listeners.forEach((fn) => fn(ready));
}

if (typeof window !== "undefined") {
  const w = window as AnyWin;
  const prev = w.__onGCastApiAvailable;
  w.__onGCastApiAvailable = (isAvailable: boolean) => {
    if (isAvailable) {
      try {
        w.cast.framework.CastContext.getInstance().setOptions({
          receiverApplicationId: w.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
          autoJoinPolicy: w.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
        });
        _notify(true);
      } catch (e) {
        console.warn("[Cast] SDK init failed:", e);
      }
    }
    if (typeof prev === "function") prev(isAvailable);
  };
}

export interface CastVideoOptions {
  src: string;
  title?: string;
  poster?: string;
}

export function useCast() {
  const [castReady, setCastReady] = useState(_castReady);

  useEffect(() => {
    if (_castReady) {
      setCastReady(true);
      return;
    }
    _listeners.push(setCastReady);
    return () => {
      _listeners = _listeners.filter((fn) => fn !== setCastReady);
    };
  }, []);

  const castVideo = useCallback(
    async ({ src, title, poster }: CastVideoOptions): Promise<boolean> => {
      const w = window as AnyWin;
      if (!castReady || !w.cast) return false;
      const context = w.cast.framework.CastContext.getInstance();
      try {
        if (!context.getCurrentSession()) {
          await context.requestSession();
        }
        const session = context.getCurrentSession();
        if (!session) return false;

        const mediaInfo = new w.chrome.cast.media.MediaInfo(src, "application/x-mpegURL");
        mediaInfo.streamType = w.chrome.cast.media.StreamType.BUFFERED;
        mediaInfo.metadata = new w.chrome.cast.media.GenericMediaMetadata();
        if (title) mediaInfo.metadata.title = title;
        if (poster) mediaInfo.metadata.images = [{ url: poster }];

        const request = new w.chrome.cast.media.LoadRequest(mediaInfo);
        await session.loadMedia(request);
        return true;
      } catch (err: unknown) {
        // "cancel" means user closed the picker — not an error
        if (err === "cancel" || (err as { code?: string })?.code === "CANCEL") return false;
        console.warn("[Cast] castVideo failed:", err);
        return false;
      }
    },
    [castReady]
  );

  return { castReady, castVideo };
}
