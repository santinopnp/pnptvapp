/**
 * UploadVideoModal — Studio Express (3-step local chunked upload wizard)
 *
 *   Step 1 "Sube tu video"   — drag-drop + one-liner description
 *                              Upload goes browser→server in 100 MB chunks
 *                              via POST multipart (/init → /chunk × N → /complete)
 *   Step 2 "Pulido por IA"   — review/edit title, description, tags
 *   Step 3 "Publicar"        — toggle feed announce → publish → done
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  initChannelVideoUpload,
  completeChannelVideoUpload,
  aiAllChannelVideo,
  updateChannelVideo,
  publishChannelVideo,
  getChannelTagTaxonomy,
  type ChannelVideo,
} from "@/lib/api";

type AccessType = "free" | "subscription" | "prime" | "paid" | "bts";
type Step = "pick" | "uploading" | "metadata" | "publish" | "done";

interface Props {
  channelId: number;
  channelName: string;
  channelSlug: string;
  accessType: AccessType;
  pricePerMonth: number | null;
  creatorUsername: string | null;
  onClose: () => void;
  onPublished?: (video: ChannelVideo) => void;
}

// Must match backend CHUNK_SIZE constant (routes.js)
const SERVER_CHUNK_SIZE = 100 * 1024 * 1024; // 100 MB
const MAX_FILE_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB (server limit)
const RETRY_DELAYS = [0, 3_000, 5_000, 10_000, 20_000];

function fmtBytes(b: number) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export default function UploadVideoModal({
  channelId,
  channelName,
  channelSlug,
  accessType,
  pricePerMonth,
  creatorUsername,
  onClose,
  onPublished,
}: Props) {
  const [step, setStep] = useState<Step>("pick");
  const [file, setFile] = useState<File | null>(null);
  const [oneLiner, setOneLiner] = useState("");
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileQueue, setFileQueue] = useState<File[]>([]);

  // Upload state
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [uploadSpeed, setUploadSpeed] = useState(0);
  const [uploadEta, setUploadEta] = useState<number | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const xhrRef = useRef<XMLHttpRequest | null>(null);
  const abortedRef = useRef(false);
  const videoIdRef = useRef<number | null>(null);
  const lastProgressRef = useRef<{ time: number; bytes: number }>({ time: 0, bytes: 0 });
  const uploadSectionRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pickerOpenRef = useRef(false);
  const pickerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // AI + metadata
  const [aiLoading, setAiLoading] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [taxonomy, setTaxonomy] = useState<string[]>([]);

  // Publish
  const [announce, setAnnounce] = useState(true);
  const [publishing, setPublishing] = useState(false);

  // Storage quota
  const [quota, setQuota] = useState<{ usedBytes: number; capBytes: number; remainingBytes: number; videoCount: number } | null>(null);
  useEffect(() => {
    fetch("/api/webapp/channels/me/storage-quota", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d?.success) setQuota({ usedBytes: d.usedBytes, capBytes: d.capBytes, remainingBytes: d.remainingBytes, videoCount: d.videoCount }); })
      .catch(() => {});
  }, []);
  const overQuota = !!(quota && file && file.size > quota.remainingBytes);

  // Load tag taxonomy once
  useEffect(() => {
    getChannelTagTaxonomy(channelId).then((r) => setTaxonomy(r.tags || [])).catch(() => {});
  }, [channelId]);

  // Abort on unmount
  useEffect(() => () => { abortedRef.current = true; xhrRef.current?.abort(); }, []);

  const validateFile = (f: File): string | null => {
    if (f.type && !f.type.startsWith("video/")) return "Solo se permiten archivos de video.";
    if (f.size > MAX_FILE_BYTES) return "El archivo es demasiado grande (máx 20 GB).";
    return null;
  };

  const handleFileSelect = (f: File) => {
    const err = validateFile(f);
    if (err) { setError(err); return; }
    setError(null);
    setFile(f);
    setTimeout(() => uploadSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 80);
  };

  const armPickerShield = () => {
    pickerOpenRef.current = true;
    if (pickerTimerRef.current) clearTimeout(pickerTimerRef.current);
    pickerTimerRef.current = setTimeout(() => { pickerOpenRef.current = false; }, 5000);
  };

  const onFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (pickerTimerRef.current) clearTimeout(pickerTimerRef.current);
    pickerTimerRef.current = setTimeout(() => { pickerOpenRef.current = false; }, 600);
    if (files.length === 0) { setError('No se recibió el archivo. Intenta de nuevo o abre desde otra carpeta.'); return; }
    handleFileSelect(files[0]);
    if (files.length > 1) setFileQueue((prev) => [...prev, ...files.slice(1)]);
  };

  /**
   * Sends a single chunk via XHR multipart POST, with retry logic.
   * Returns when the chunk is confirmed received by the server.
   */
  const sendChunk = useCallback((
    fileToUpload: File,
    uploadId: string,
    chunkIndex: number,
    totalChunks: number,
    chunkSize: number,
    baseBytes: number,
  ): Promise<void> => {
    const total = fileToUpload.size;
    const start = chunkIndex * chunkSize;
    const end = Math.min(start + chunkSize, total);
    const blob = fileToUpload.slice(start, end);

    const attempt = (retryAttempt: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (abortedRef.current) { resolve(); return; }

        const fd = new FormData();
        fd.append("uploadId", uploadId);
        fd.append("chunkIndex", String(chunkIndex));
        fd.append("totalChunks", String(totalChunks));
        fd.append("chunk", blob, fileToUpload.name);

        const xhr = new XMLHttpRequest();
        xhrRef.current = xhr;

        xhr.upload.onprogress = (e) => {
          if (abortedRef.current) return;
          const uploaded = baseBytes + e.loaded;
          const pct = Math.round((uploaded / total) * 100);
          setUploadPct(pct);
          setUploadedBytes(uploaded);

          const now = Date.now();
          const elapsed = (now - lastProgressRef.current.time) / 1000;
          if (elapsed > 0.5) {
            const speed = (uploaded - lastProgressRef.current.bytes) / elapsed;
            setUploadSpeed(Math.max(0, speed));
            setUploadEta(speed > 0 ? Math.ceil((total - uploaded) / speed) : null);
            lastProgressRef.current = { time: now, bytes: uploaded };
          }
        };

        xhr.onload = () => {
          if (abortedRef.current) { resolve(); return; }
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else if ((xhr.status === 429 || xhr.status >= 500) && retryAttempt < RETRY_DELAYS.length - 1) {
            setRetryCount(retryAttempt + 1);
            setTimeout(() => attempt(retryAttempt + 1).then(resolve).catch(reject), RETRY_DELAYS[retryAttempt + 1]);
          } else {
            reject(new Error(`HTTP ${xhr.status} en chunk ${chunkIndex}`));
          }
        };

        xhr.onerror = () => {
          if (abortedRef.current) { resolve(); return; }
          if (retryAttempt < RETRY_DELAYS.length - 1) {
            setRetryCount(retryAttempt + 1);
            setTimeout(() => attempt(retryAttempt + 1).then(resolve).catch(reject), RETRY_DELAYS[retryAttempt + 1]);
          } else {
            reject(new Error(`Error de red en chunk ${chunkIndex}`));
          }
        };

        xhr.ontimeout = () => {
          if (!abortedRef.current && retryAttempt < RETRY_DELAYS.length - 1) {
            setRetryCount(retryAttempt + 1);
            setTimeout(() => attempt(retryAttempt + 1).then(resolve).catch(reject), RETRY_DELAYS[retryAttempt + 1]);
          } else {
            reject(new Error(`Timeout en chunk ${chunkIndex}`));
          }
        };

        xhr.timeout = 30 * 60 * 1000;
        xhr.open("POST", `/api/webapp/channels/${channelId}/videos/chunk`);
        xhr.withCredentials = true;
        xhr.send(fd);
      });

    return attempt(0).then(() => { setRetryCount(0); });
  }, [channelId]);

  const startUpload = useCallback(async (fileToUpload: File, description1Line: string) => {
    setError(null);
    setStep("uploading");
    setUploadPct(0);
    setUploadedBytes(0);
    setUploadSpeed(0);
    setUploadEta(null);
    setRetryCount(0);
    abortedRef.current = false;

    lastProgressRef.current = { time: Date.now(), bytes: 0 };

    const totalChunks = Math.ceil(fileToUpload.size / SERVER_CHUNK_SIZE);

    // 1. Init upload session
    let uploadId: string;
    let chunkSize: number;
    try {
      const res = await initChannelVideoUpload(channelId, {
        fileName: fileToUpload.name,
        fileSize: fileToUpload.size,
        totalChunks,
      });
      uploadId = res.uploadId;
      chunkSize = res.chunkSize;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(`No se pudo iniciar la subida: ${msg}`);
      setStep("pick");
      return;
    }

    // 2. Send chunks sequentially
    const actualTotalChunks = Math.ceil(fileToUpload.size / chunkSize);
    for (let i = 0; i < actualTotalChunks; i++) {
      if (abortedRef.current) return;
      try {
        await sendChunk(fileToUpload, uploadId, i, actualTotalChunks, chunkSize, i * chunkSize);
      } catch (err) {
        if (abortedRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(`La subida falló: ${msg}. Intenta de nuevo.`);
        setStep("pick");
        return;
      }
    }

    if (abortedRef.current) return;

    setUploadPct(100);
    setUploadedBytes(fileToUpload.size);
    setUploadSpeed(0);
    setUploadEta(null);

    // 3. Complete — assemble + create DB record
    let videoId: number;
    try {
      const completeRes = await completeChannelVideoUpload(channelId, { uploadId });
      videoId = completeRes.video.id;
      videoIdRef.current = videoId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(`Error al finalizar la subida: ${msg}`);
      setStep("pick");
      return;
    }

    // 4. Transition to metadata; fire AI in background
    setStep("metadata");
    if (description1Line.trim()) {
      setAiLoading(true);
      aiAllChannelVideo(channelId, videoId, description1Line.trim())
        .then((r) => {
          setTitle(r.title || "");
          setDescription(r.description || "");
          setTags(r.tags || []);
        })
        .catch(() => {})
        .finally(() => setAiLoading(false));
    }
  }, [channelId, sendChunk]);

  const handlePublish = async () => {
    if (!videoIdRef.current) return;
    if (!title.trim()) { setError("El título es requerido para publicar."); return; }
    setPublishing(true);
    setError(null);
    try {
      await updateChannelVideo(channelId, videoIdRef.current, { title: title.trim(), description, tags, post_to_feed: announce });
      const res = await publishChannelVideo(channelId, videoIdRef.current);
      setStep("done");
      onPublished?.(res.video);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Error al publicar. Intenta de nuevo.");
    } finally {
      setPublishing(false);
    }
  };

  const resetAll = () => {
    abortedRef.current = true;
    xhrRef.current?.abort();
    setStep("pick");
    setFile(null);
    setOneLiner("");
    setError(null);
    setUploadPct(0);
    setUploadedBytes(0);
    setTitle("");
    setDescription("");
    setTags([]);
    setFileQueue([]);
    videoIdRef.current = null;
  };

  const startNext = () => {
    if (fileQueue.length === 0) { resetAll(); return; }
    const [next, ...rest] = fileQueue;
    setFileQueue(rest);
    abortedRef.current = false;
    xhrRef.current = null;
    setStep("pick");
    setFile(next);
    setOneLiner("");
    setError(null);
    setUploadPct(0);
    setUploadedBytes(0);
    setTitle("");
    setDescription("");
    setTags([]);
    videoIdRef.current = null;
  };

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDrag(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    handleFileSelect(files[0]);
    if (files.length > 1) setFileQueue((prev) => [...prev, ...files.slice(1)]);
  }, []);

  const accessBadge = {
    free: { label: "GRATIS", color: "#34D399" },
    subscription: { label: "PAGO", color: "#FBBF24" },
    prime: { label: "PRIME", color: "#FFB454" },
    paid: { label: "PAGO", color: "#FBBF24" },
    bts: { label: "CRYSTAL", color: "#A78BFA" },
  }[accessType]!;

  // ── Step renders ─────────────────────────────────────────────────────────────

  const renderPick = () => (
    <div className="p-5 space-y-4">
      {/* Storage quota bar */}
      {quota && (() => {
        const pct = Math.min(100, Math.round((quota.usedBytes / quota.capBytes) * 100));
        const warn = quota.remainingBytes < 500 * 1024 * 1024;
        const barColor = overQuota ? "#DC2626" : warn ? "#F59E0B" : "#5ED1C4";
        return (
          <div className="rounded-xl px-4 py-3 space-y-2" style={{ background: "#111", border: "1px solid rgba(255,255,255,0.08)" }}>
            <div className="flex justify-between text-xs">
              <span className="text-white/70 font-semibold">Almacenamiento · Storage</span>
              <span className="text-white/80 font-mono">{fmtBytes(quota.usedBytes)} / {fmtBytes(quota.capBytes)}</span>
            </div>
            <div className="w-full rounded-full overflow-hidden" style={{ height: 6, background: "#1E1E1E" }}>
              <div style={{ width: `${pct}%`, height: "100%", background: barColor, transition: "width .3s" }} />
            </div>
            <div className="flex justify-between text-[10px] text-white/50">
              <span>{quota.videoCount} {quota.videoCount === 1 ? "video" : "videos"}</span>
              <span>{fmtBytes(quota.remainingBytes)} libre · free</span>
            </div>
            {overQuota && file && (
              <p className="text-[11px] font-semibold" style={{ color: "#F87171" }}>
                Este archivo ({fmtBytes(file.size)}) excede el espacio disponible. Borra un video antes de continuar.
                <br />
                <span className="text-white/50 font-normal">This file exceeds your available space. Delete a video to free up room.</span>
              </p>
            )}
          </div>
        );
      })()}

      {/* Drop zone */}
      <div
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={onDrop}
        className="relative rounded-2xl flex flex-col items-center justify-center gap-3 py-10 px-4 transition-colors overflow-hidden"
        style={{
          border: `2px dashed ${drag ? "#D4007A" : "rgba(212,0,122,.3)"}`,
          background: drag ? "rgba(212,0,122,.06)" : "rgba(255,255,255,.02)",
          minHeight: 180,
        }}
      >
        <input
          type="file"
          multiple
          onChange={onFileInputChange}
          onClick={armPickerShield}
          onPointerDown={armPickerShield}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          aria-label="Elegir video"
          style={{ zIndex: 1 }}
        />
        <div className="pointer-events-none flex flex-col items-center gap-3">
          <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke={drag ? "#D4007A" : "rgba(255,255,255,.35)"} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 10l-4 4l-4-4" />
            <path d="M11 14V3" />
            <path d="M5 21h14" />
            <rect x="3" y="3" width="4" height="4" rx="1" />
            <rect x="17" y="3" width="4" height="4" rx="1" />
          </svg>
          {file ? (
            <div className="text-center">
              <p className="text-sm font-semibold text-white">{file.name}</p>
              <p className="text-xs text-white/50 mt-0.5">{fmtBytes(file.size)}</p>
            </div>
          ) : (
            <div className="text-center">
              <p className="text-sm font-semibold text-white">Arrastra tu video aquí</p>
              <p className="text-xs text-white/40 mt-0.5">o toca para elegir · MP4, MOV, WebM · máx 20 GB</p>
            </div>
          )}
        </div>
      </div>

      <div
        className="relative w-full rounded-xl overflow-hidden"
        style={{ background: "linear-gradient(90deg,#D4007A,#7B61FF)" }}
      >
        <div className="w-full py-3 text-sm font-bold text-white flex items-center justify-center pointer-events-none select-none">
          📁 Elegir desde archivos
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={onFileInputChange}
          onClick={armPickerShield}
          onPointerDown={armPickerShield}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          aria-label="Elegir video"
        />
      </div>

      {/* One-liner */}
      <div ref={uploadSectionRef}>
        {file && (
          <div>
            <label className="block text-xs font-semibold text-white/60 mb-1.5">
              ¿De qué trata en una línea?{" "}
              <span className="text-white/30">— opcional, la IA genera título y tags a partir de esto</span>
            </label>
            <textarea id="pnp-uploadvideomodal-1"
              rows={2}
              maxLength={300}
              value={oneLiner}
              onChange={(e) => setOneLiner(e.target.value)}
              placeholder="Ej: Mi primera sesión en cuero con mi compañero de cuarto..."
              className="w-full rounded-xl px-3 py-2.5 text-sm resize-none"
              style={{
                background: "#161616",
                border: "1px solid #2A2A2A",
                color: "#fff",
                outline: "none",
              }}
            />
          </div>
        )}

        {error && <p className="text-xs font-medium mt-2" style={{ color: "#FF6B6B" }}>{error}</p>}

        <button
          disabled={!file || overQuota}
          onClick={() => file && !overQuota && startUpload(file, oneLiner)}
          className="w-full py-3.5 rounded-xl text-sm font-bold transition-opacity disabled:opacity-30 mt-3"
          style={{ background: "linear-gradient(90deg,#D4007A,#7B61FF)", color: "#fff" }}
        >
          {overQuota ? "Sin espacio · No storage" : "Subir video →"}
        </button>
        <p className="text-center text-xs text-white/30 mt-2">
          Chunks de 100 MB directo al servidor — se reinicia automáticamente si se corta
        </p>
      </div>
    </div>
  );

  const fmtSpeed = (bps: number) => {
    if (bps < 1024) return `${bps.toFixed(0)} B/s`;
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
    return `${(bps / 1024 / 1024).toFixed(1)} MB/s`;
  };
  const fmtEta = (sec: number) => {
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
    return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  };

  const renderUploading = () => (
    <div className="p-6 space-y-5 flex flex-col items-center text-center">
      <div className="w-16 h-16 rounded-full flex items-center justify-center" style={{ background: "rgba(212,0,122,.12)", border: "1px solid rgba(212,0,122,.3)" }}>
        {retryCount > 0 ? (
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#FFB454" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M1 4v6h6" /><path d="M23 20v-6h-6" />
            <path d="M20.49 9A9 9 0 005.64 5.64L1 10m22 4l-4.64 4.36A9 9 0 013.51 15" />
          </svg>
        ) : (
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#D4007A" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
        )}
      </div>

      <div className="w-full">
        <div className="flex justify-between text-xs text-white/50 mb-1.5">
          <span>
            {retryCount > 0
              ? `Reintentando chunk… (${retryCount}/5)`
              : uploadPct === 100 ? "Procesando…" : "Subiendo…"}
          </span>
          <span style={{ color: retryCount > 0 ? "#FFB454" : undefined }}>{uploadPct}%</span>
        </div>
        <div className="w-full rounded-full overflow-hidden" style={{ height: 6, background: "#1E1E1E" }}>
          <div
            className="h-full rounded-full transition-all duration-300"
            style={{
              width: `${uploadPct}%`,
              background: retryCount > 0
                ? "linear-gradient(90deg,#FFB454,#D4007A)"
                : "linear-gradient(90deg,#D4007A,#7B61FF)",
            }}
          />
        </div>
        <div className="flex justify-between text-xs text-white/40 mt-1.5">
          <span>{fmtBytes(uploadedBytes)} de {file ? fmtBytes(file.size) : "—"}</span>
          <span>
            {uploadSpeed > 0 && `${fmtSpeed(uploadSpeed)}`}
            {uploadEta !== null && uploadSpeed > 0 && ` · ${fmtEta(uploadEta)}`}
          </span>
        </div>
        <p className="text-[10px] text-white/25 mt-1">
          Chunks de 100 MB · 5 reintentos automáticos por chunk
        </p>
      </div>

      {aiLoading && (
        <p className="text-xs text-white/40 flex items-center gap-2">
          <span className="inline-block w-3 h-3 rounded-full border-2 border-white/20 border-t-pink-500 animate-spin" />
          IA generando metadata…
        </p>
      )}

      <button
        onClick={() => { abortedRef.current = true; xhrRef.current?.abort(); setRetryCount(0); setStep("pick"); }}
        className="text-xs text-white/30 underline decoration-dotted hover:text-white/60"
      >
        Cancelar subida
      </button>
    </div>
  );

  const renderMetadata = () => (
    <div className="p-5 space-y-4">
      <p className="text-xs font-bold tracking-widest text-white/40">PASO 2 DE 3</p>

      {aiLoading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="rounded-xl animate-pulse" style={{ height: i === 2 ? 64 : 40, background: "#161616" }} />
          ))}
          <p className="text-xs text-center text-white/40">IA generando metadata…</p>
        </div>
      ) : (
        <>
          {/* Title */}
          <div>
            <label className="block text-xs font-semibold text-white/60 mb-1">Título</label>
            <input id="pnp-uploadvideomodal-2"
              type="text"
              maxLength={255}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Título del video"
              className="w-full rounded-xl px-3 py-2.5 text-sm"
              style={{ background: "#161616", border: "1px solid #2A2A2A", color: "#fff", outline: "none" }}
            />
          </div>

          {/* Description */}
          <div>
            <label className="block text-xs font-semibold text-white/60 mb-1">Descripción</label>
            <textarea id="pnp-uploadvideomodal-3"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Descripción del video"
              className="w-full rounded-xl px-3 py-2.5 text-sm resize-none"
              style={{ background: "#161616", border: "1px solid #2A2A2A", color: "#fff", outline: "none" }}
            />
          </div>

          {/* Tags */}
          <div>
            <label className="block text-xs font-semibold text-white/60 mb-1.5">Tags</label>
            <div className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <button
                  key={tag}
                  onClick={() => setTags(tags.filter((t) => t !== tag))}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold transition-colors"
                  style={{ background: "rgba(212,0,122,.15)", border: "1px solid rgba(212,0,122,.4)", color: "#FF4DA6" }}
                >
                  {tag} ✕
                </button>
              ))}
              {taxonomy.filter((t) => !tags.includes(t)).slice(0, 8).map((tag) => (
                <button
                  key={tag}
                  onClick={() => tags.length < 8 && setTags([...tags, tag])}
                  className="px-2.5 py-1 rounded-full text-xs font-semibold transition-colors"
                  style={{ background: "#161616", border: "1px solid #2A2A2A", color: "#A1A1A3" }}
                >
                  + {tag}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {/* Thumbnail placeholder */}
      <div>
        <label className="block text-xs font-semibold text-white/60 mb-1.5">Portada</label>
        <p className="text-xs text-white/30">La portada se genera automáticamente del video.</p>
      </div>

      {error && <p className="text-xs font-medium" style={{ color: "#FF6B6B" }}>{error}</p>}

      <button
        onClick={() => setStep("publish")}
        className="w-full py-3.5 rounded-xl text-sm font-bold"
        style={{ background: "linear-gradient(90deg,#D4007A,#7B61FF)", color: "#fff" }}
      >
        Siguiente →
      </button>
    </div>
  );

  const renderPublish = () => (
    <div className="p-5 space-y-4">
      <p className="text-xs font-bold tracking-widest text-white/40">PASO 3 DE 3</p>

      {/* Preview card */}
      <div className="rounded-2xl overflow-hidden" style={{ background: "#161616", border: "1px solid #2A2A2A" }}>
        <div className="p-3 space-y-1">
          <div className="flex items-center gap-2">
            <span
              className="px-2 py-0.5 rounded-full text-[9px] font-bold"
              style={{ background: `${accessBadge.color}22`, color: accessBadge.color, border: `1px solid ${accessBadge.color}55` }}
            >
              {accessBadge.label}
            </span>
            <p className="text-sm font-semibold text-white truncate">{title || "Sin título"}</p>
          </div>
          {description && (
            <p className="text-xs text-white/50 line-clamp-2">{description}</p>
          )}
          {tags.length > 0 && (
            <div className="flex gap-1 flex-wrap pt-0.5">
              {tags.slice(0, 4).map((t) => (
                <span key={t} className="text-[10px] px-1.5 py-0.5 rounded" style={{ background: "#111", color: "#A1A1A3" }}>{t}</span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Announce toggle */}
      <div className="flex items-center justify-between rounded-xl px-4 py-3" style={{ background: "#161616", border: "1px solid #2A2A2A" }}>
        <div>
          <p className="text-sm font-semibold text-white">Anunciar en el feed</p>
          <p className="text-xs text-white/40 mt-0.5">Publica un teaser y notifica a tus seguidores</p>
        </div>
        <button
          onClick={() => setAnnounce((v) => !v)}
          className="relative w-11 h-6 rounded-full transition-colors flex-none"
          style={{ background: announce ? "#D4007A" : "#2A2A2A" }}
          role="switch"
          aria-checked={announce}
        >
          <span
            className="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-transform"
            style={{ left: announce ? "calc(100% - 22px)" : "2px" }}
          />
        </button>
      </div>

      {error && <p className="text-xs font-medium" style={{ color: "#FF6B6B" }}>{error}</p>}

      <div className="flex gap-2">
        <button
          onClick={() => setStep("metadata")}
          className="flex-1 py-3 rounded-xl text-sm font-semibold"
          style={{ background: "#161616", border: "1px solid #2A2A2A", color: "#A1A1A3" }}
        >
          ← Atrás
        </button>
        <button
          onClick={handlePublish}
          disabled={publishing || !title.trim()}
          className="flex-[2] py-3 rounded-xl text-sm font-bold transition-opacity disabled:opacity-40"
          style={{ background: "linear-gradient(90deg,#D4007A,#7B61FF)", color: "#fff" }}
        >
          {publishing ? "Publicando…" : "Publicar"}
        </button>
      </div>
    </div>
  );

  const renderDone = () => (
    <div className="p-8 flex flex-col items-center text-center gap-4">
      <div className="w-16 h-16 rounded-full flex items-center justify-center" style={{ background: "rgba(52,199,89,.12)", border: "1px solid rgba(52,199,89,.3)" }}>
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#34C759" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 13l4 4L19 7" />
        </svg>
      </div>
      <div>
        <p className="text-lg font-bold text-white">¡Video publicado!</p>
        <p className="text-sm text-white/50 mt-1">
          El video está disponible en tu canal.
        </p>
      </div>
      <div className="flex gap-2 w-full">
        <a
          href={`/channels?channel=${encodeURIComponent(channelSlug)}`}
          className="flex-1 py-3 rounded-xl text-sm font-semibold text-center"
          style={{ background: "#161616", border: "1px solid #2A2A2A", color: "#fff" }}
        >
          Ver canal →
        </a>
        {fileQueue.length > 0 ? (
          <button
            onClick={startNext}
            className="flex-1 py-3 rounded-xl text-sm font-bold"
            style={{ background: "linear-gradient(90deg,#D4007A,#7B61FF)", color: "#fff" }}
          >
            Siguiente ({fileQueue.length} restante{fileQueue.length !== 1 ? "s" : ""}) →
          </button>
        ) : (
          <button
            onClick={resetAll}
            className="flex-1 py-3 rounded-xl text-sm font-bold"
            style={{ background: "linear-gradient(90deg,#D4007A,#7B61FF)", color: "#fff" }}
          >
            Subir otro
          </button>
        )}
      </div>
    </div>
  );

  // ── Modal shell ──────────────────────────────────────────────────────────────
  const stepLabel = { pick: "Sube tu video", uploading: "Subiendo…", metadata: "Pulido por IA", publish: "Publicar", done: "¡Listo!" }[step];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center"
      role="dialog"
      aria-modal="true"
      aria-label="Subir video"
    >
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={step === "uploading" ? undefined : () => { if (pickerOpenRef.current) return; onClose(); }} aria-hidden="true" />
      <div
        className="relative w-full sm:max-w-md max-h-[92dvh] overflow-hidden flex flex-col rounded-t-2xl sm:rounded-2xl"
        style={{
          background: "#0D0D0D",
          border: "1px solid rgba(255,255,255,0.08)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.7)",
        }}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b flex-none" style={{ borderColor: "rgba(255,255,255,0.06)" }}>
          <div>
            <p className="text-xs text-white/40 font-medium">
              {channelName}{fileQueue.length > 0 ? ` · +${fileQueue.length} en cola` : ""}
            </p>
            <h2 className="text-sm font-bold text-white leading-tight">{stepLabel}</h2>
          </div>
          {step !== "uploading" && (
            <button onClick={() => { if (pickerOpenRef.current) return; onClose(); }} aria-label="Cerrar" className="text-white/40 hover:text-white transition-colors">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>

        {/* Progress dots */}
        {step !== "done" && (
          <div className="flex gap-1.5 px-4 py-2 flex-none">
            {(["pick", "metadata", "publish"] as const).map((s, i) => {
              const stepOrder = { pick: 0, uploading: 0, metadata: 1, publish: 2, done: 3 };
              const active = stepOrder[step] >= i;
              return (
                <div
                  key={s}
                  className="h-1 flex-1 rounded-full transition-all duration-300"
                  style={{ background: active ? "linear-gradient(90deg,#D4007A,#7B61FF)" : "#1E1E1E" }}
                />
              );
            })}
          </div>
        )}

        {/* Content */}
        <div className="flex-1 overflow-y-auto">
          {step === "pick" && renderPick()}
          {step === "uploading" && renderUploading()}
          {step === "metadata" && renderMetadata()}
          {step === "publish" && renderPublish()}
          {step === "done" && renderDone()}
        </div>
      </div>
    </div>
  );
}
