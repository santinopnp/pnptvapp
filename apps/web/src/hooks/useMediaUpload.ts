/**
 * useMediaUpload — tus resumable upload hook with HEIC conversion + image compression.
 * Uploads to /api/webapp/social/uploads/tus/ (endpoint provided by parallel agent).
 *
 * Uploads are serialised one-at-a-time so multiple video selections don't
 * saturate the connection and stall.
 */

import { useCallback, useRef, useState } from "react";
import * as tus from "tus-js-client";

const API_BASE = import.meta.env.VITE_API_URL || "https://pnptv.app";
const TUS_ENDPOINT = `${API_BASE}/api/webapp/social/uploads/tus/`;
const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB
const COMPRESS_THRESHOLD = 500 * 1024; // skip if <500 KB
const MAX_CONCURRENT = 1; // upload one file at a time for stability

export type UploadStatus = "queued" | "uploading" | "done" | "error" | "cancelled";

export interface UploadState {
  id: string;
  status: UploadStatus;
  progress: number; // 0-100
  url?: string;
  error?: string;
  file: File;
  previewUrl: string;
}

interface UseMediaUploadReturn {
  items: Record<string, UploadState>;
  addFile: (file: File) => string;
  cancelFile: (id: string) => void;
  retryFile: (id: string) => void;
  clear: () => void;
}

async function convertHeic(file: File): Promise<File> {
  const mime = file.type.toLowerCase();
  if (mime !== "image/heic" && mime !== "image/heif") return file;
  try {
    const heic2any = (await import("heic2any")).default;
    const blob = await heic2any({ blob: file, toType: "image/jpeg", quality: 0.9 }) as Blob;
    return new File([blob], file.name.replace(/\.(heic|heif)$/i, ".jpg"), { type: "image/jpeg" });
  } catch {
    return file;
  }
}

async function compressImage(file: File): Promise<File> {
  if (!file.type.startsWith("image/") || file.size < COMPRESS_THRESHOLD) return file;
  try {
    const compress = (await import("browser-image-compression")).default;
    const compressed = await compress(file, {
      maxSizeMB: 2,
      maxWidthOrHeight: 2560,
      useWebWorker: true,
      fileType: "image/jpeg",
    });
    return new File([compressed], file.name.replace(/\.[^.]+$/, ".jpg"), { type: "image/jpeg" });
  } catch {
    return file;
  }
}

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function useMediaUpload(): UseMediaUploadReturn {
  const [items, setItems] = useState<Record<string, UploadState>>({});
  const uploadsRef = useRef<Record<string, tus.Upload>>({});
  const previewsRef = useRef<Record<string, string>>({});
  // Sequential queue: list of [id, File] waiting to start
  const queueRef = useRef<Array<[string, File]>>([]);
  const activeCountRef = useRef(0);

  const updateItem = useCallback((id: string, patch: Partial<UploadState>) => {
    setItems((prev) => {
      if (!prev[id]) return prev;
      return { ...prev, [id]: { ...prev[id], ...patch } };
    });
  }, []);

  // Forward declaration — drainQueue calls startUpload, startUpload calls drainQueue on finish
  const drainQueueRef = useRef<() => void>(() => {});

  const startUpload = useCallback(
    async (id: string, rawFile: File) => {
      updateItem(id, { status: "uploading", progress: 0, error: undefined });

      let file = rawFile;
      try {
        file = await convertHeic(rawFile);
        if (file.type.startsWith("image/")) {
          file = await compressImage(file);
        }
      } catch {
        file = rawFile;
      }

      // Background task wrapper for native (@capacitor/background-task optional)
      let taskId: string | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let bgTaskModule: any;
      try {
        if (
          typeof window !== "undefined" &&
          (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.()
        ) {
          // eslint-disable-next-line no-new-func
          bgTaskModule = await new Function('return import("@capacitor/background-task")')();
          taskId = (await bgTaskModule.BackgroundTask.beforeExit(async () => {})).taskId;
        }
      } catch {
        bgTaskModule = undefined;
      }

      const finishBgTask = () => {
        if (taskId && bgTaskModule) {
          try { bgTaskModule.BackgroundTask.finish({ taskId }); } catch { /* noop */ }
        }
      };

      const onDone = () => {
        delete uploadsRef.current[id];
        finishBgTask();
        activeCountRef.current = Math.max(0, activeCountRef.current - 1);
        drainQueueRef.current();
      };

      const upload = new tus.Upload(file, {
        endpoint: TUS_ENDPOINT,
        chunkSize: CHUNK_SIZE,
        retryDelays: [0, 1000, 3000, 5000, 10000],
        headers: { "X-Requested-With": "XMLHttpRequest" },
        metadata: {
          filename: file.name,
          filetype: file.type,
        },
        onProgress(bytesUploaded, bytesTotal) {
          const pct = Math.round((bytesUploaded / bytesTotal) * 100);
          updateItem(id, { progress: pct });
        },
        onSuccess({ lastResponse }: tus.OnSuccessPayload) {
          const url = lastResponse.getHeader("Upload-Location") ?? upload.url ?? "";
          updateItem(id, { status: "done", progress: 100, url });
          onDone();
        },
        onError(err) {
          updateItem(id, { status: "error", error: err instanceof Error ? err.message : String(err) });
          onDone();
        },
      });

      uploadsRef.current[id] = upload;
      upload.start();
    },
    [updateItem]
  );

  // Pull the next queued file and start it if below the concurrency limit
  const drainQueue = useCallback(() => {
    while (activeCountRef.current < MAX_CONCURRENT && queueRef.current.length > 0) {
      const next = queueRef.current.shift();
      if (!next) break;
      const [nextId, nextFile] = next;
      activeCountRef.current += 1;
      startUpload(nextId, nextFile);
    }
  }, [startUpload]);

  // Keep the ref in sync so the closure inside startUpload always calls the latest version
  drainQueueRef.current = drainQueue;

  const addFile = useCallback(
    (file: File): string => {
      const id = makeId();
      const previewUrl = URL.createObjectURL(file);
      previewsRef.current[id] = previewUrl;
      setItems((prev) => ({
        ...prev,
        [id]: { id, status: "queued", progress: 0, file, previewUrl },
      }));
      queueRef.current.push([id, file]);
      // Kick the queue on next tick so caller receives the id first
      setTimeout(() => drainQueueRef.current(), 0);
      return id;
    },
    []
  );

  const cancelFile = useCallback((id: string) => {
    // Remove from waiting queue if not yet started
    queueRef.current = queueRef.current.filter(([qid]) => qid !== id);
    const upload = uploadsRef.current[id];
    if (upload) {
      upload.abort(true).catch(() => {});
      delete uploadsRef.current[id];
      activeCountRef.current = Math.max(0, activeCountRef.current - 1);
      drainQueueRef.current();
    }
    setItems((prev) => {
      if (!prev[id]) return prev;
      return { ...prev, [id]: { ...prev[id], status: "cancelled", progress: 0 } };
    });
  }, []);

  const retryFile = useCallback(
    (id: string) => {
      setItems((prev) => {
        if (!prev[id]) return prev;
        const item = prev[id];
        queueRef.current.push([id, item.file]);
        setTimeout(() => drainQueueRef.current(), 0);
        return { ...prev, [id]: { ...item, status: "queued", progress: 0, error: undefined } };
      });
    },
    []
  );

  const clear = useCallback(() => {
    queueRef.current = [];
    activeCountRef.current = 0;
    Object.entries(uploadsRef.current).forEach(([, u]) => u.abort(true).catch(() => {}));
    uploadsRef.current = {};
    Object.values(previewsRef.current).forEach((url) => URL.revokeObjectURL(url));
    previewsRef.current = {};
    setItems({});
  }, []);

  return { items, addFile, cancelFile, retryFile, clear };
}
