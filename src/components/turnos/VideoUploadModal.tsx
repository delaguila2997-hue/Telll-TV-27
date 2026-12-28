import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { doc, serverTimestamp, setDoc } from 'firebase/firestore';
import {
  CheckCircle2,
  Clock,
  Film,
  RefreshCw,
  ShieldCheck,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { auth, db } from '../../lib/firebase';
import {
  apiRequest,
  createUploadTraceId,
  fetchUploadQueueStatus,
  isFileNotReadableError,
  uploadTempVideoToStorageOrServer,
} from '../../lib/api';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { FREE_SEGMENT_DURATION_SECONDS } from '../../shared/schedule';
import { syncUploadedVideoToSeedStore } from '../../lib/p2p/p2pSeedStore';
import type { ReservationItem, UploadQueueReservationItem, VideoItem } from '../../types/telltv';

interface VideoUploadModalProps {
  reservation: ReservationItem;
  initialQueueItem?: UploadQueueReservationItem | null;
  onClose: () => void;
  onCompleted: () => void;
}

type ModalStage = 'workflow' | 'uploading' | 'processing' | 'done' | 'error';

const ALLOWED_VIDEO_EXT_RE = /\.(mp4|mov|qt|m4v|webm|3gp|3gpp|3g2|mkv|avi|mpeg|mpg|ogv|ts|mts)$/i;
const MAX_UPLOAD_VIDEO_BYTES = 40 * 1024 * 1024;

interface InspectedMeta {
  durationSeconds: number;
  width: number;
  height: number;
  previewAvailable: boolean;
}

async function hasMagicVideoSignature(file: File): Promise<boolean> {
  try {
    const headerBuf = await file.slice(0, 512).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    if (bytes.length < 4) return false;
    // ISO Base Media (MP4, MOV, M4V, 3GP): "ftyp" in first 512 bytes
    for (let i = 4; i <= bytes.length - 4; i += 1) {
      if (
        bytes[i] === 0x66 &&
        bytes[i + 1] === 0x74 &&
        bytes[i + 2] === 0x79 &&
        bytes[i + 3] === 0x70
      ) {
        return true;
      }
    }
    // WebM / Matroska (EBML): 1A 45 DF A3
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return true;
    }
    // AVI ("RIFF....AVI ")
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x41 &&
      bytes[9] === 0x56 &&
      bytes[10] === 0x49 &&
      bytes[11] === 0x20
    ) {
      return true;
    }
    // Ogg ("OggS")
    if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
      return true;
    }
    // MPEG-PS (00 00 01 BA) or MPEG-TS sync byte (0x47)
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0xba) {
      return true;
    }
    if (bytes[0] === 0x47) return true;
    return false;
  } catch (err) {
    if (isFileNotReadableError(err)) {
      throw err;
    }
    return false;
  }
}

function hasHintedVideoType(file: File): boolean {
  const mime = String(file.type || '').toLowerCase().trim();
  if (mime.startsWith('video/') || mime === 'application/mp4' || mime === 'application/x-matroska') {
    return true;
  }
  return ALLOWED_VIDEO_EXT_RE.test(file.name || '');
}

async function isCompatibleVideo(file: File): Promise<boolean> {
  if (hasHintedVideoType(file)) return true;
  return hasMagicVideoSignature(file);
}

async function inspectVideoMetadata(
  file: File,
  fallbackDurationSeconds: number,
): Promise<InspectedMeta> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.src = url;

    let settled = false;
    const finish = (result: InspectedMeta) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      URL.revokeObjectURL(url);
      resolve(result);
    };

    const timeoutId = window.setTimeout(() => {
      finish({
        durationSeconds: fallbackDurationSeconds,
        width: 1080,
        height: 1920,
        previewAvailable: false,
      });
    }, 6000);

    video.onloadedmetadata = () => {
      const rawDuration = Number(video.duration);
      const durationSeconds =
        Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : fallbackDurationSeconds;
      const width = video.videoWidth || 1080;
      const height = video.videoHeight || 1920;

      finish({
        durationSeconds,
        width,
        height,
        previewAvailable: Number.isFinite(rawDuration) && rawDuration > 0,
      });
    };

    video.onerror = () => {
      finish({
        durationSeconds: fallbackDurationSeconds,
        width: 1080,
        height: 1920,
        previewAvailable: false,
      });
    };
  });
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function VideoUploadModal({
  reservation,
  initialQueueItem,
  onClose,
  onCompleted,
}: VideoUploadModalProps) {
  const { publicProfile } = useAuth();
  const { lang, t } = useLanguage();
  const maxDuration = FREE_SEGMENT_DURATION_SECONDS;

  const [queueItem, setQueueItem] = useState<UploadQueueReservationItem | null>(initialQueueItem ?? null);
  const [windowRange, setWindowRange] = useState<{ start: number; end: number } | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedMeta, setSelectedMeta] = useState<InspectedMeta | null>(null);
  const [inspectingFile, setInspectingFile] = useState(false);

  const [title, setTitle] = useState('');
  const [modalStage, setModalStage] = useState<ModalStage>('workflow');
  const [uploadPercent, setUploadPercent] = useState(0);
  const [storagePercent, setStoragePercent] = useState<number | null>(null);
  const [resumedNotice, setResumedNotice] = useState<string | null>(null);
  const [statusText, setStatusText] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [fileReferenceExpired, setFileReferenceExpired] = useState(false);
  const [resultVideo, setResultVideo] = useState<VideoItem | null>(null);
  const [pendingSeedRetry, setPendingSeedRetry] = useState<{
    video: VideoItem;
    seedSyncId?: string;
    serverChangedBytes: boolean;
  } | null>(null);

  useEffect(() => {
    let active = true;
    const refreshQueue = async () => {
      try {
        const snap = await fetchUploadQueueStatus(lang);
        if (!active) return;
        if (typeof snap.windowStart === 'number' && typeof snap.windowEnd === 'number') {
          setWindowRange({ start: snap.windowStart, end: snap.windowEnd });
        }
        const matched = snap.reservations.find((r) => r.reservationId === reservation.reservationId) || null;
        setQueueItem(matched);
      } catch {
        // Ignore transient poll errors
      }
    };
    void refreshQueue();
    const timer = window.setInterval(() => {
      void refreshQueue();
    }, 6000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [lang, reservation.reservationId]);

  const isWaitingInQueue = queueItem?.status === 'WAITING';
  const isBusy = modalStage === 'uploading' || modalStage === 'processing';

  const handleFileChange = async (
    e: ChangeEvent<HTMLInputElement>,
    options?: { resumeIfSame?: boolean },
  ) => {
    if (isBusy || isWaitingInQueue) return;
    setErrorMsg(null);
    const inputEl = e.currentTarget;
    const chosen = inputEl.files?.[0];
    inputEl.value = '';
    if (!chosen) return;

    if (chosen.size <= 0) {
      setErrorMsg(t.upload.emptyFileErr);
      return;
    }

    if (chosen.size > MAX_UPLOAD_VIDEO_BYTES) {
      setSelectedFile(null);
      setSelectedMeta(null);
      setFileReferenceExpired(false);
      setErrorMsg(t.turnos.recommendationNotice);
      return;
    }

    const previousFile = selectedFile;
    const isSameFile = Boolean(
      previousFile &&
        previousFile.name === chosen.name &&
        previousFile.size === chosen.size &&
        previousFile.lastModified === chosen.lastModified,
    );

    setInspectingFile(true);
    try {
      // Check cheap MIME/extension hint (or 512-byte signature) before copying up to 40 MiB into memory.
      let compatible = false;
      try {
        compatible = await isCompatibleVideo(chosen);
      } catch (compatErr) {
        if (isFileNotReadableError(compatErr)) {
          setSelectedFile(null);
          setSelectedMeta(null);
          setFileReferenceExpired(false);
          setErrorMsg(t.upload.fileReferenceExpiredErr);
          return;
        }
        compatible = false;
      }

      if (!compatible) {
        setSelectedFile(null);
        setSelectedMeta(null);
        setFileReferenceExpired(false);
        setErrorMsg(t.upload.incompatibleFormatErr);
        return;
      }

      // Snapshot bytes into heap memory while Android's content:// permission is still fresh.
      let stableFile: File = chosen;
      try {
        const bytes = await chosen.arrayBuffer();
        stableFile = new File([bytes], chosen.name, {
          type: chosen.type,
          lastModified: chosen.lastModified,
        });
      } catch (readErr) {
        if (isFileNotReadableError(readErr)) {
          setSelectedFile(null);
          setSelectedMeta(null);
          setFileReferenceExpired(false);
          setErrorMsg(t.upload.fileReferenceExpiredErr);
          return;
        }
        stableFile = chosen;
      }

      const inspected = await inspectVideoMetadata(stableFile, maxDuration);
      if (inspected.previewAvailable && inspected.durationSeconds > maxDuration + 1.5) {
        setSelectedFile(null);
        setSelectedMeta(null);
        setFileReferenceExpired(false);
        setErrorMsg(
          `${t.upload.durationExceededErrPrefix} ${Math.ceil(inspected.durationSeconds)}s ${t.upload.durationExceededErrSuffix}`,
        );
        return;
      }

      setSelectedFile(stableFile);
      setSelectedMeta(inspected);
      setFileReferenceExpired(false);
      if (!title) {
        setTitle(
          (stableFile.name || '').replace(/\.[^/.]+$/, '').slice(0, 100) ||
            `${t.broadcast.slotLabel} ${reservation.segmentNumber}`,
        );
      }

      if (options?.resumeIfSame && isSameFile && title.trim().length > 0) {
        void startUploadAndSchedule(undefined, {
          file: stableFile,
          meta: inspected,
          preserveProgress: true,
        });
      } else if (options?.resumeIfSame) {
        setUploadPercent(0);
        setModalStage('workflow');
      }
    } finally {
      setInspectingFile(false);
    }
  };

  const startUploadAndSchedule = async (
    e?: FormEvent,
    override?: { file: File; meta: InspectedMeta; preserveProgress?: boolean },
  ) => {
    e?.preventDefault();
    const activeFile = override?.file ?? selectedFile;
    const activeMeta = override?.meta ?? selectedMeta;
    if (!activeFile || !activeMeta || !auth.currentUser || !publicProfile) return;
    if (isWaitingInQueue) {
      setErrorMsg(t.upload.queueLockedWarning);
      return;
    }
    if (activeFile.size > MAX_UPLOAD_VIDEO_BYTES) {
      setErrorMsg(t.turnos.recommendationNotice);
      return;
    }
    if (!title.trim()) {
      setErrorMsg(t.upload.missingTitleErr);
      return;
    }

    setErrorMsg(null);
    setFileReferenceExpired(false);
    setResumedNotice(null);
    if (!override?.preserveProgress) {
      setUploadPercent(0);
    }
    setStoragePercent(null);
    setModalStage('uploading');
    setStatusText(t.upload.uploadingStatus);

    const traceId = createUploadTraceId();
    try {
      const videoId = `vid_${Date.now()}_${reservation.segmentNumber}`;
      const uploadRes = await uploadTempVideoToStorageOrServer({
        file: activeFile,
        videoId,
        reservationId: reservation.reservationId,
        cycleId: reservation.cycleId,
        segmentType: 'free',
        durationSeconds: activeMeta.durationSeconds,
        uploadTraceId: traceId,
        onProgress: (pct, resumedFromOffset) => {
          setUploadPercent(pct);
          if (resumedFromOffset && resumedFromOffset > 0) {
            setResumedNotice(
              `${t.upload.resumedFromPrefix} ${(resumedFromOffset / (1024 * 1024)).toFixed(1)} MB (${pct}%)`,
            );
          }
        },
        onStageProgress: (info) => {
          setUploadPercent(info.uploadPercent);
          if (info.stage === 'uploading') {
            setModalStage('uploading');
            setStoragePercent(null);
            setStatusText(t.upload.uploadingStatus);
          } else if (info.stage === 'verifying' || info.stage === 'compressing') {
            setModalStage('processing');
            setStoragePercent(null);
            setStatusText(t.upload.optimizingStatus);
          } else if (info.stage === 'preparing_p2p') {
            setModalStage('processing');
            setStoragePercent(null);
            setStatusText(t.upload.preparingP2pStatus);
          } else {
            setModalStage('processing');
            if (typeof info.storagePercent === 'number' && info.storagePercent < 100) {
              setStoragePercent(info.storagePercent);
            } else {
              setStoragePercent(null);
            }
            setStatusText(t.upload.uploadingStorageStatus);
          }
        },
      });

      setModalStage('processing');
      setStoragePercent(null);
      setStatusText(t.upload.publishingTurnStatus);

      const finalWidth = uploadRes.aspectWidth || activeMeta.width;
      const finalHeight = uploadRes.aspectHeight || activeMeta.height;
      const finalDuration = Math.min(uploadRes.durationSeconds || activeMeta.durationSeconds, maxDuration);
      const orientation: 'vertical' | 'horizontal' | 'square' =
        finalHeight > finalWidth ? 'vertical' : finalWidth > finalHeight ? 'horizontal' : 'square';

      const submitRes = await apiRequest<{ video: VideoItem }>('/api/videos/submit', {
        method: 'POST',
        requireAuth: true,
        uploadTraceId: traceId,
        body: JSON.stringify({
          videoId,
          reservationId: reservation.reservationId,
          title: title.trim(),
          mediaUrl: uploadRes.mediaUrl,
          storageProvider: uploadRes.storageProvider,
          supabasePath: uploadRes.supabasePath,
          storagePath: uploadRes.storagePath,
          mimeType: uploadRes.mimeType,
          fileSizeBytes: uploadRes.fileSizeBytes,
          durationSeconds: finalDuration,
          aspectWidth: finalWidth,
          aspectHeight: finalHeight,
          orientation,
          fileHash: uploadRes.fileHash,
          p2pManifest: uploadRes.p2pManifest,
        }),
      });

      const currentUser = auth.currentUser;
      if (!currentUser) {
        throw new Error(
          lang === 'es'
            ? 'Inicia sesión nuevamente para completar la subida.'
            : 'Please sign in again to complete the upload.',
        );
      }

      // Send Firestore notification in background so publication confirmation never waits on it.
      const notifId = `notif_${Date.now()}`;
      void setDoc(doc(db, 'notifications', notifId), {
        notificationId: notifId,
        userId: currentUser.uid,
        title: t.upload.scheduledTitle,
        message: `"${submitRes.video.title}" · ${t.broadcast.slotLabel} #${reservation.segmentNumber} (${reservation.cycleId})`,
        type: 'schedule',
        read: false,
        createdAt: serverTimestamp(),
      }).catch(() => {});

      const targetManifest = submitRes.video.p2pManifest || uploadRes.p2pManifest;
      const serverChangedBytes = Boolean(uploadRes.wasCompressed || uploadRes.wasModified);
      setResultVideo(submitRes.video);

      if (!targetManifest) {
        setPendingSeedRetry({
          video: submitRes.video,
          seedSyncId: uploadRes.seedSyncId,
          serverChangedBytes,
        });
        setModalStage('done');
        return;
      }

      setStoragePercent(null);
      setStatusText(t.upload.preparingP2pStatus);
      try {
        const idToken = await currentUser.getIdToken();
        await syncUploadedVideoToSeedStore({
          videoId: submitRes.video.videoId,
          localFile: activeFile,
          serverChangedBytes,
          seedSyncId: uploadRes.seedSyncId,
          idToken,
          manifest: targetManifest,
          mimeType: submitRes.video.mimeType,
          durationSeconds: submitRes.video.durationSeconds,
          fileHash: submitRes.video.fileHash,
          endEpochMs: submitRes.video.endEpochMs,
        });
        setPendingSeedRetry(null);
        // Release up to 40 MiB in-memory snapshot once upload and local seed setup succeed.
        setSelectedFile(null);
      } catch (seedErr) {
        const detail = seedErr instanceof Error ? seedErr.message : String(seedErr);
        console.error('[TELLTV-P2P-SEED]', {
          videoId: submitRes.video.videoId,
          name: seedErr instanceof Error ? seedErr.name : undefined,
          error: detail,
        });
        // Publication already succeeded on the server; preserve retry state without telling user to re-upload.
        setPendingSeedRetry({
          video: submitRes.video,
          seedSyncId: uploadRes.seedSyncId,
          serverChangedBytes,
        });
      }

      setModalStage('done');
    } catch (err) {
      const errObj = err as Error & { code?: string; status?: number };
      const technicalDetail = err instanceof Error ? err.message : String(err || 'upload_error');
      const expired = errObj?.code === 'FILE_REFERENCE_EXPIRED' || isFileNotReadableError(err);
      console.error('[TELLTV-UPLOAD]', {
        traceId,
        code: expired ? 'FILE_REFERENCE_EXPIRED' : errObj?.code,
        status: errObj?.status,
        detail: technicalDetail,
      });
      const containsTechJargon =
        /\b(p2p|webrtc|ice|sha-256|sha256|seed|seeder|peer|datachannel|manifest|manifiesto|chunk|fragmento|hash|signaling|señalización|supabase|sqlite|mp4|ffprobe|ffmpeg|tus|xhr|xmlhttprequest|domexception|notreadableerror|file_reference_expired|http\s+\d{3})\b|could not be read|permission problems/i.test(
          technicalDetail,
        );
      setFileReferenceExpired(expired);
      const safeMsg = expired
        ? t.upload.fileReferenceExpiredErr
        : errObj?.code === 'UPLOAD_QUEUE_WAITING' || errObj?.status === 423
        ? t.upload.queueLockedWarning
        : errObj?.code === 'VIDEO_EXCEEDS_40MB_LIMIT' || errObj?.status === 413
        ? t.turnos.recommendationNotice
        : containsTechJargon
        ? t.upload.uploadErrorFallback
        : technicalDetail || t.upload.uploadErrorFallback;
      setErrorMsg(safeMsg);
      setModalStage('error');
    }
  };

  const handleRetrySeedPreparation = async () => {
    if (!pendingSeedRetry || !auth.currentUser) return;
    const { video, seedSyncId, serverChangedBytes } = pendingSeedRetry;
    if (!video.p2pManifest) {
      setErrorMsg(
        lang === 'es'
          ? 'No se pudo preparar el video. Inténtalo nuevamente.'
          : 'Could not prepare the video. Please try again.',
      );
      return;
    }
    setModalStage('processing');
    setStatusText(t.upload.optimizingStatus);
    setErrorMsg(null);
    try {
      const idToken = await auth.currentUser.getIdToken();
      await syncUploadedVideoToSeedStore({
        videoId: video.videoId,
        localFile: selectedFile,
        serverChangedBytes,
        seedSyncId,
        idToken,
        manifest: video.p2pManifest,
        mimeType: video.mimeType,
        durationSeconds: video.durationSeconds,
        fileHash: video.fileHash,
        endEpochMs: video.endEpochMs,
      });
      setPendingSeedRetry(null);
      setResultVideo(video);
      setModalStage('done');
    } catch (seedErr) {
      const detail = seedErr instanceof Error ? seedErr.message : String(seedErr);
      console.error('[TELLTV-P2P-SEED]', {
        videoId: video.videoId,
        name: seedErr instanceof Error ? seedErr.name : undefined,
        error: detail,
      });
      setErrorMsg(
        lang === 'es'
          ? 'No se pudo preparar el video. Inténtalo nuevamente.'
          : 'Could not prepare the video. Please try again.',
      );
      setModalStage('error');
    }
  };

  const canSubmitUpload = Boolean(
    selectedFile &&
      selectedMeta &&
      selectedFile.size <= MAX_UPLOAD_VIDEO_BYTES &&
      !isWaitingInQueue &&
      !inspectingFile &&
      !isBusy &&
      title.trim().length > 0,
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-t-3xl sm:rounded-3xl p-5 pb-safe space-y-4 max-h-[92dvh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-display font-bold text-white">
              {t.upload.modalTitlePrefix}{String(reservation.segmentNumber).padStart(3, '0')}
            </h2>
          </div>
          {!isBusy && (
            <button
              type="button"
              onClick={onClose}
              aria-label={t.common.close}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full bg-zinc-900 text-zinc-400 hover:text-white"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {errorMsg && (
          <div className="rounded-xl border border-red-500/40 bg-red-950/40 p-3 text-xs text-red-200">
            {errorMsg}
          </div>
        )}

        {modalStage === 'workflow' && isWaitingInQueue && (
          <div className="rounded-2xl border border-amber-500/35 bg-amber-950/30 p-5 space-y-3 text-center">
            <Clock className="w-8 h-8 text-amber-400 mx-auto" />
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-white">
                {t.turnos.waitingBtnDisabled}
              </h3>
              <p className="text-xs font-mono text-amber-300">
                {t.turnos.queuePositionLabel} #{queueItem?.queuePosition ?? 1}
                {windowRange && windowRange.start <= windowRange.end
                  ? ` · ${t.turnos.activeUploadsLabel} #${String(windowRange.start).padStart(3, '0')}–#${String(windowRange.end).padStart(3, '0')}`
                  : ''}
              </p>
            </div>
            <p className="text-xs text-amber-100/85 leading-relaxed">
              {t.turnos.waitingNote}
            </p>
            <button
              type="button"
              onClick={onClose}
              className="w-full min-h-[42px] rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold"
            >
              {t.common.close}
            </button>
          </div>
        )}

        {modalStage === 'workflow' && !isWaitingInQueue && (
          <form onSubmit={startUploadAndSchedule} className="space-y-4">
            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-center text-xs text-zinc-200">
              {t.turnos.recommendationNotice}
            </div>

            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/55 p-4 space-y-3">
              <div className="rounded-xl border border-dashed border-zinc-700 bg-zinc-950/60 p-4 text-center space-y-3">
                <Film className="w-7 h-7 text-red-400 mx-auto" />

                <label className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white cursor-pointer">
                  <Upload className="w-3.5 h-3.5" />
                  <span>
                    {inspectingFile
                      ? t.upload.verifyingVideo
                      : selectedFile
                      ? t.upload.changeGalleryVideo
                      : t.upload.chooseFromGallery}
                  </span>
                  <input
                    type="file"
                    accept="video/*,.mp4,.mov,.qt,.m4v,.webm,.3gp,.3gpp,.3g2,.mkv,.avi,.mpeg,.mpg,.ogv,.ts,.mts"
                    onChange={(e) => void handleFileChange(e)}
                    className="sr-only"
                  />
                </label>

                {selectedMeta && selectedFile && (
                  <p className="text-[11px] font-mono text-emerald-400">
                    {selectedFile.name} · {formatMb(selectedFile.size)}
                    {selectedMeta.previewAvailable ? ` · ${selectedMeta.durationSeconds.toFixed(1)}s` : ''}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300">{t.upload.titleLabel}</label>
                <input
                  type="text"
                  required
                  maxLength={140}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t.upload.titlePlaceholder}
                  className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
                />
              </div>

              <button
                type="submit"
                disabled={!canSubmitUpload}
                className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm uppercase tracking-wide disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {t.upload.uploadVideoBtn}
              </button>
            </div>
          </form>
        )}

        {(modalStage === 'uploading' || modalStage === 'processing') && (
          <div className="py-6 text-center space-y-5">
            <div className="w-16 h-16 rounded-full border-4 border-zinc-800 border-t-red-500 animate-spin mx-auto" />
            <div className="space-y-1.5">
              <h3 className="text-lg font-display font-bold text-white">
                {modalStage === 'uploading' ? t.upload.uploadingTitle : t.upload.schedulingTitle}
              </h3>
              <p className="text-sm text-zinc-400 max-w-xs mx-auto">
                {modalStage === 'uploading' ? t.upload.keepWindowOpen : t.common.processing}
              </p>
            </div>

            {modalStage === 'uploading' && (
              <div className="space-y-2 max-w-xs mx-auto">
                <div className="w-full h-2 bg-zinc-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-red-600 transition-all duration-150"
                    style={{ width: `${uploadPercent}%` }}
                  />
                </div>
                <p className="text-xs font-mono text-zinc-300 tabular-nums">
                  {t.upload.uploadingPercent} {uploadPercent}%
                </p>
                {resumedNotice && <p className="text-[11px] text-emerald-400">{resumedNotice}</p>}
              </div>
            )}

            {modalStage === 'processing' && (
              <div className="space-y-2.5 max-w-xs mx-auto">
                {storagePercent !== null && storagePercent < 100 ? (
                  <>
                    <div className="w-full h-2 bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 transition-all duration-200"
                        style={{ width: `${storagePercent}%` }}
                      />
                    </div>
                    <p className="text-xs font-mono text-zinc-300 tabular-nums">
                      {t.upload.uploadingStoragePercent} {storagePercent}%
                    </p>
                  </>
                ) : (
                  <div className="w-full h-2 bg-zinc-800 rounded-full overflow-hidden">
                    <div className="h-full w-2/5 bg-red-500/80 rounded-full animate-pulse" />
                  </div>
                )}
                <div className="inline-flex items-center justify-center gap-2 text-xs text-zinc-200">
                  <ShieldCheck className="w-4 h-4 text-red-500 shrink-0" />
                  <span>{statusText}</span>
                </div>
              </div>
            )}
          </div>
        )}

        {modalStage === 'error' && (
          <div className="py-4 space-y-3 text-center">
            <p className="text-sm text-zinc-300">
              {uploadPercent > 0 && uploadPercent < 100
                ? `${t.upload.interruptedAtPrefix} ${uploadPercent}%.`
                : t.upload.couldNotCompleteUpload}
            </p>
            <div className="flex flex-col gap-2">
              {fileReferenceExpired && !pendingSeedRetry ? (
                <label className="w-full min-h-[46px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer">
                  <Upload className="w-4 h-4" />
                  <span>{t.upload.reselectSameVideoBtn}</span>
                  <input
                    type="file"
                    accept="video/*,.mp4,.mov,.qt,.m4v,.webm,.3gp,.3gpp,.3g2,.mkv,.avi,.mpeg,.mpg,.ogv,.ts,.mts"
                    onChange={(e) => void handleFileChange(e, { resumeIfSame: true })}
                    className="sr-only"
                  />
                </label>
              ) : (
                <button
                  type="button"
                  disabled={!pendingSeedRetry && isWaitingInQueue}
                  onClick={() =>
                    void (pendingSeedRetry ? handleRetrySeedPreparation() : startUploadAndSchedule())
                  }
                  className="w-full min-h-[46px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-40"
                >
                  <RefreshCw className="w-4 h-4" />
                  <span>
                    {pendingSeedRetry
                      ? lang === 'es'
                        ? 'Reintentar'
                        : 'Retry'
                      : `${t.upload.retryResumeBtn} (${uploadPercent}%)`}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setModalStage('workflow');
                  setUploadPercent(0);
                  setFileReferenceExpired(false);
                  setErrorMsg(null);
                  setPendingSeedRetry(null);
                }}
                className="w-full min-h-[42px] rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold"
              >
                {t.upload.chooseAnotherVideo}
              </button>
            </div>
          </div>
        )}

        {modalStage === 'done' && resultVideo && (
          <div className="py-4 space-y-4 text-center">
            {resultVideo.status === 'rejected' ? (
              <XCircle className="w-12 h-12 text-red-500 mx-auto" />
            ) : (
              <CheckCircle2 className="w-12 h-12 text-emerald-500 mx-auto" />
            )}
            <div className="space-y-1">
              <h3 className="text-lg font-display font-bold text-white">
                {resultVideo.status === 'rejected'
                  ? t.upload.couldNotScheduleTitle
                  : pendingSeedRetry
                  ? t.upload.publishedPendingSeedTitle
                  : t.upload.scheduledTitle}
              </h3>
              {(resultVideo.rejectionReason || resultVideo.moderationSummary) && (
                <p className="text-xs text-zinc-400 leading-relaxed">
                  {resultVideo.rejectionReason || resultVideo.moderationSummary}
                </p>
              )}
            </div>
            <p className="text-xs text-zinc-400">
              {resultVideo.status === 'rejected'
                ? t.upload.tempFileRemoved
                : pendingSeedRetry
                ? t.upload.publishedPendingSeedDesc
                : `${t.upload.scheduledSummaryPrefix}${String(resultVideo.segmentNumber).padStart(3, '0')} (${resultVideo.cycleId}) ${t.upload.scheduledSummarySuffix}`}
            </p>
            {pendingSeedRetry && (
              <button
                type="button"
                onClick={() => void handleRetrySeedPreparation()}
                className="w-full min-h-[44px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2"
              >
                <RefreshCw className="w-4 h-4" />
                <span>{t.upload.retryPrepareP2pBtn}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onCompleted}
              className="w-full min-h-[46px] rounded-xl bg-white text-zinc-950 text-sm font-semibold"
            >
              {t.common.done}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
