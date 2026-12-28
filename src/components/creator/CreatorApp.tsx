import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import {
  Activity,
  AlertOctagon,
  CalendarClock,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Film,
  LayoutDashboard,
  LogOut,
  MessageSquareWarning,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Tv,
  Upload,
  Users,
  Wrench,
  X,
} from 'lucide-react';
import { auth, db } from '../../lib/firebase';
import {
  apiRequest,
  createUploadTraceId,
  uploadTempVideoToStorageOrServer,
  type UploadStageInfo,
} from '../../lib/api';
import {
  deleteSeedVideo,
  syncUploadedVideoToSeedStore,
  updateSeedVideoSchedule,
} from '../../lib/p2p/p2pSeedStore';
import { handleFirestoreError, OperationType } from '../../lib/firestoreErrors';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import {
  translateReservationStatus,
  translateVideoStatusLabel,
  type Language,
} from '../../shared/i18n';
import {
  FREE_SEGMENT_DURATION_SECONDS,
  TOTAL_DAILY_SEGMENTS,
  type BroadcastClockState,
  type ScheduleSlotDefinition,
} from '../../shared/schedule';
import type {
  PublicUserProfile,
  ReservationItem,
  StorageCleanupMetrics,
  VideoItem,
} from '../../types/telltv';
import { TellTvLogo } from '../TellTvLogo';

type CreatorSection =
  | 'overview'
  | 'calendar'
  | 'scheduled_videos'
  | 'users'
  | 'reservations'
  | 'incidents'
  | 'diagnostics';

interface CalendarDaySummary {
  cycleId: string;
  reservedCount: number;
  adminReservedCount: number;
  availableCount: number;
  isToday: boolean;
  isPast: boolean;
}

interface CalendarSlotReservation {
  reservationId: string;
  ownerId: string;
  username: string;
  channelName: string;
  status: string;
  isAdminReservation: boolean;
  videoId?: string;
  videoTitle?: string;
  moderationPreviewUrl?: string;
  videoStatusLabel?: string;
}

interface CalendarSlotItem extends ScheduleSlotDefinition {
  isPast: boolean;
  reservation: CalendarSlotReservation | null;
}

interface CreatorCalendarResponse {
  ok: boolean;
  clock: BroadcastClockState;
  month: string;
  selectedDate: string;
  periodLabel: string;
  days: CalendarDaySummary[];
  slots: CalendarSlotItem[];
}

interface DiagnosticsReportState {
  generatedAt: string;
  env: string;
  overallStatus: 'healthy' | 'warning' | 'critical';
  subsystems: Array<{
    id: string;
    label: string;
    status: 'healthy' | 'degraded' | 'unavailable';
    summary: string;
    checkedExternally: boolean;
  }>;
  issues: Array<{
    id: string;
    code: string;
    severity: 'low' | 'medium' | 'high' | 'critical';
    safeRepairable: boolean;
    requiresIntervention: boolean;
    targetType: string;
    targetId: string;
    description: string;
  }>;
  queues: {
    pending: number;
    inProgress: number;
    completed: number;
    failed: number;
    requiresIntervention: number;
    items: Array<{
      id: string;
      kind: 'video' | 'system';
      target: string;
      rawStatus: string;
      statusLabel: string;
      attempts: number;
      maxAttempts: number;
      lastError?: string;
      updatedAt: string;
    }>;
  };
  summaryCounts: {
    totalIssues: number;
    safeRepairableCount: number;
    requiresInterventionCount: number;
    deletedAccountsTotal: number;
    deletedAccountsPending: number;
  };
  storageMetrics?: StorageCleanupMetrics;
}

interface AvatarStorageStatusResponse {
  ok: boolean;
  videoBucket: string;
  avatarBucket: {
    configuredName: string;
    exists: boolean;
    bucketId: string | null;
    bucketName: string | null;
    isPrivate: boolean | null;
    availableBuckets: string[];
    readyForUpload: boolean;
    error: string | null;
  };
  summary: {
    totalActiveUsers: number;
    supabaseCount: number;
    localOnlyCount: number;
    externalOAuthCount: number;
    noneCount: number;
    recoverableCount: number;
  };
}

interface CreatorOverviewData {
  clock: BroadcastClockState;
  supabaseConfigured?: boolean;
  stats: {
    totalUsers: number;
    activeUsers: number;
    cycleReservations: number;
    adminScheduledCount?: number;
    openIncidents: number;
  };
  videos: VideoItem[];
  adminScheduledVideos?: VideoItem[];
  reservations: ReservationItem[];
  users: Array<{
    uid: string;
    username: string;
    channelName: string;
    email: string;
    phoneE164?: string;
    fullName?: string;
    location?: string;
    status: 'active' | 'suspended' | 'deleted';
  }>;
  incidents: Array<{
    id: string;
    title: string;
    category: string;
    severity: string;
    status: 'open' | 'investigating' | 'resolved';
    description: string;
    createdBy: string;
    createdAt: string;
  }>;
  activityLogs: Array<{
    id: string;
    actorEmail: string;
    action: string;
    targetType: string;
    targetId: string;
    details: string;
    createdAt: string;
  }>;
}

interface CreatorAppProps {
  onOpenPublicApp: () => void;
}

const SLOT_RANGE_BOUNDS = [
  { start: 1, end: TOTAL_DAILY_SEGMENTS, isAll: true },
  { start: 1, end: 200, isAll: false },
  { start: 201, end: 400, isAll: false },
  { start: 401, end: 600, isAll: false },
  { start: 601, end: 800, isAll: false },
  { start: 801, end: 1000, isAll: false },
  { start: 1001, end: 1200, isAll: false },
  { start: 1201, end: TOTAL_DAILY_SEGMENTS, isAll: false },
];

function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function probeLocalVideoFile(file: File): Promise<{
  durationSeconds: number;
  width: number;
  height: number;
}> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    v.src = url;
    let done = false;
    const finish = (res: { durationSeconds: number; width: number; height: number }) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(res);
    };
    const timer = window.setTimeout(() => {
      finish({ durationSeconds: FREE_SEGMENT_DURATION_SECONDS, width: 1080, height: 1920 });
    }, 5000);
    v.onloadedmetadata = () => {
      finish({
        durationSeconds:
          Number.isFinite(v.duration) && v.duration > 0
            ? v.duration
            : FREE_SEGMENT_DURATION_SECONDS,
        width: v.videoWidth || 1080,
        height: v.videoHeight || 1920,
      });
    };
    v.onerror = () => {
      finish({ durationSeconds: FREE_SEGMENT_DURATION_SECONDS, width: 1080, height: 1920 });
    };
  });
}

function getLocalizedStatusBadge(v: VideoItem, lang: Language): { label: string; className: string } {
  const label = translateVideoStatusLabel(v.status, v.displayStatusLabel, lang);
  if (v.status === 'scheduled' || v.status === 'approved' || v.status === 'pending_broadcast') {
    return { label, className: 'bg-emerald-100 text-emerald-800' };
  }
  if (v.status === 'saved') {
    return { label, className: 'bg-blue-100 text-blue-800' };
  }
  if (v.status === 'broadcasted') {
    return { label, className: 'bg-slate-200 text-slate-700' };
  }
  return { label, className: 'bg-red-100 text-red-700' };
}

export function CreatorApp({ onOpenPublicApp }: CreatorAppProps) {
  const { authReady, firebaseUser, isAdmin, signInGoogle, signInEmail, logOut } = useAuth();
  const { lang, t, setLanguage } = useLanguage();
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [adminAuthError, setAdminAuthError] = useState<string | null>(null);
  const [adminAuthBusy, setAdminAuthBusy] = useState(false);

  const slotRanges = useMemo(
    () =>
      SLOT_RANGE_BOUNDS.map((b) => ({
        ...b,
        label: b.isAll ? t.creator.all479 : `${b.start}–${b.end}`,
      })),
    [t.creator.all479],
  );

  const [section, setSection] = useState<CreatorSection>('overview');
  const [data, setData] = useState<CreatorOverviewData | null>(null);
  const [scheduledVideos, setScheduledVideos] = useState<VideoItem[]>([]);
  const [firestoreUsers, setFirestoreUsers] = useState<PublicUserProfile[]>([]);

  // Private Calendar state
  const [calMonth, setCalMonth] = useState<string>('');
  const [calDate, setCalDate] = useState<string>('');
  const [calendarData, setCalendarData] = useState<CreatorCalendarResponse | null>(null);
  const [calRangeIndex, setCalRangeIndex] = useState<number>(0);
  const [calStatusFilter, setCalStatusFilter] = useState<'all' | 'available' | 'occupied' | 'admin'>('all');
  const [calReservingSeg, setCalReservingSeg] = useState<number | null>(null);
  const [rescheduleTarget, setRescheduleTarget] = useState<{
    reservationId: string;
    currentCycleId: string;
    currentSegment: number;
    targetCycleId: string;
    targetSegment: number;
  } | null>(null);

  // VIDEOS PROGRAMADOS state
  const [videoFilter, setVideoFilter] = useState<
    'all' | 'saved' | 'scheduled' | 'pending_broadcast' | 'broadcasted' | 'cancelled'
  >('all');
  const [showNewVideoForm, setShowNewVideoForm] = useState(false);
  const [newVidTitle, setNewVidTitle] = useState('');
  const [newVidFile, setNewVidFile] = useState<File | null>(null);
  const [newVidMode, setNewVidMode] = useState<'saved' | 'scheduled'>('saved');
  const [newVidCycleId, setNewVidCycleId] = useState('');
  const [newVidSegment, setNewVidSegment] = useState<number>(1);
  const [newVidBusy, setNewVidBusy] = useState(false);
  const [newVidPercent, setNewVidPercent] = useState(0);
  const [newVidStageInfo, setNewVidStageInfo] = useState<UploadStageInfo | null>(null);

  const [editVideoTarget, setEditVideoTarget] = useState<{
    video: VideoItem;
    title: string;
    mode: 'saved' | 'scheduled';
    cycleId: string;
    segmentNumber: number;
  } | null>(null);
  const [replacingVideoId, setReplacingVideoId] = useState<string | null>(null);
  const [replacePercent, setReplacePercent] = useState(0);
  const [replaceStageInfo, setReplaceStageInfo] = useState<UploadStageInfo | null>(null);
  const [confirmDeleteVideoId, setConfirmDeleteVideoId] = useState<string | null>(null);
  const [previewMedia, setPreviewMedia] = useState<{ title: string; subtitle: string; url: string } | null>(
    null,
  );
  const [previewError, setPreviewError] = useState(false);
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);

  useEffect(() => {
    setPreviewError(false);
    setPreviewRetryNonce(0);
  }, [previewMedia?.url]);

  // Incident UI state
  const [incTitle, setIncTitle] = useState('');
  const [incCategory, setIncCategory] = useState<'broadcast' | 'payment' | 'moderation' | 'security' | 'system'>('broadcast');
  const [incSeverity, setIncSeverity] = useState<'low' | 'medium' | 'high' | 'critical'>('medium');
  const [incDesc, setIncDesc] = useState('');

  const [loading, setLoading] = useState(false);
  const [diagReport, setDiagReport] = useState<DiagnosticsReportState | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const [lastRepairSummary, setLastRepairSummary] = useState<string | null>(null);
  const [avatarStatus, setAvatarStatus] = useState<AvatarStorageStatusResponse | null>(null);
  const [avatarMigrateBusy, setAvatarMigrateBusy] = useState(false);
  const [avatarMigrateSummary, setAvatarMigrateSummary] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadCalendar = useCallback(async (monthParam?: string, dateParam?: string) => {
    const qs = new URLSearchParams();
    if (monthParam) qs.set('month', monthParam);
    if (dateParam) qs.set('date', dateParam);
    const calRes = await apiRequest<CreatorCalendarResponse>(
      `/api/creator/calendar${qs.toString() ? `?${qs.toString()}` : ''}`,
      { requireAuth: true },
    );
    setCalendarData(calRes);
    setCalMonth(calRes.month);
    setCalDate(calRes.selectedDate);
    return calRes;
  }, []);

  const loadCreatorData = useCallback(async () => {
    if (!firebaseUser || !isAdmin) return;
    setLoading(true);
    try {
      const overview = await apiRequest<CreatorOverviewData>('/api/creator/overview', {
        requireAuth: true,
      });
      setData(overview);
      if (!newVidCycleId && overview.clock?.cycleId) {
        setNewVidCycleId(overview.clock.cycleId);
      }

      const [schedVideosRes] = await Promise.all([
        apiRequest<{ ok: boolean; videos: VideoItem[] }>('/api/creator/scheduled-videos', {
          requireAuth: true,
        }),
        loadCalendar(calMonth || undefined, calDate || overview.clock.cycleId),
      ]);
      setScheduledVideos(schedVideosRes.videos || []);

      try {
        const uSnap = await getDocs(query(collection(db, 'users'), limit(100)));
        setFirestoreUsers(uSnap.docs.map((d) => d.data() as PublicUserProfile));
      } catch {
        // Non-fatal
      }

      try {
        const [diagRes, avRes] = await Promise.all([
          apiRequest<{ ok: boolean; report: DiagnosticsReportState }>('/api/creator/diagnostics', {
            requireAuth: true,
          }),
          apiRequest<AvatarStorageStatusResponse>('/api/creator/avatars/status', {
            requireAuth: true,
          }).catch(() => null),
        ]);
        if (diagRes.report) {
          setDiagReport(diagRes.report);
        }
        if (avRes?.ok) {
          setAvatarStatus(avRes);
        }
      } catch {
        // Non-fatal
      }
    } catch (err) {
      setBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error cargando panel TELL TV CREATOR.',
      });
    } finally {
      setLoading(false);
    }
  }, [calDate, calMonth, firebaseUser, isAdmin, loadCalendar, newVidCycleId]);

  useEffect(() => {
    if (authReady && isAdmin) {
      void loadCreatorData();
    }
  }, [authReady, isAdmin, loadCreatorData]);

  const handleSelectCalendarDay = async (targetMonth: string, targetDate: string) => {
    setBanner(null);
    try {
      await loadCalendar(targetMonth, targetDate);
    } catch (err) {
      setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Error cargando día del calendario.' });
    }
  };

  const handleAdminReserveSlot = async (cycleId: string, segmentNumber: number) => {
    setBanner(null);
    setCalReservingSeg(segmentNumber);
    try {
      await apiRequest('/api/creator/reservations', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({ cycleId, segmentNumber }),
      });
      setBanner({
        type: 'ok',
        text: `Reserva privada creada para ${cycleId} · Turno #${String(segmentNumber).padStart(3, '0')}.`,
      });
      await loadCalendar(calMonth, cycleId);
      await loadCreatorData();
    } catch (err) {
      setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Error reservando turno.' });
    } finally {
      setCalReservingSeg(null);
    }
  };

  const handleConfirmRescheduleReservation = async (e: FormEvent) => {
    e.preventDefault();
    if (!rescheduleTarget) return;
    setBanner(null);
    try {
      await apiRequest(`/api/creator/reservations/${encodeURIComponent(rescheduleTarget.reservationId)}`, {
        method: 'PATCH',
        requireAuth: true,
        body: JSON.stringify({
          cycleId: rescheduleTarget.targetCycleId,
          segmentNumber: Number(rescheduleTarget.targetSegment),
        }),
      });
      setBanner({
        type: 'ok',
        text: `Reserva reprogramada a ${rescheduleTarget.targetCycleId} · Turno #${rescheduleTarget.targetSegment}.`,
      });
      setRescheduleTarget(null);
      await loadCreatorData();
    } catch (err) {
      setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Error reprogramando reserva.' });
    }
  };

  const handleCreateAdminVideo = async (e: FormEvent) => {
    e.preventDefault();
    if (!newVidFile || !newVidTitle.trim()) return;
    setBanner(null);
    setNewVidBusy(true);
    setNewVidPercent(0);
    setNewVidStageInfo(null);
    const traceId = createUploadTraceId();
    try {
      const probed = await probeLocalVideoFile(newVidFile);
      if (probed.durationSeconds > FREE_SEGMENT_DURATION_SECONDS + 1.5) {
        throw new Error(
          `El video dura ${probed.durationSeconds.toFixed(1)}s y supera el máximo de 1 minuto (60s).`,
        );
      }

      const cycleForUpload =
        newVidMode === 'scheduled' && newVidCycleId
          ? newVidCycleId
          : data?.clock.cycleId || 'bank';

      const uploaded = await uploadTempVideoToStorageOrServer({
        file: newVidFile,
        reservationId: 'admin_bank',
        cycleId: cycleForUpload,
        segmentType: 'free',
        durationSeconds: probed.durationSeconds,
        isAdminLibrary: true,
        uploadTraceId: traceId,
        onProgress: (pct) => setNewVidPercent(pct),
        onStageProgress: (info) => setNewVidStageInfo(info),
      });

      const w = uploaded.aspectWidth || probed.width;
      const h = uploaded.aspectHeight || probed.height;
      const dur = Math.min(FREE_SEGMENT_DURATION_SECONDS, uploaded.durationSeconds || probed.durationSeconds);
      const orientation: 'vertical' | 'horizontal' | 'square' =
        h > w ? 'vertical' : w > h ? 'horizontal' : 'square';

      const createdRes = await apiRequest<{ video: VideoItem }>('/api/creator/scheduled-videos', {
        method: 'POST',
        requireAuth: true,
        uploadTraceId: traceId,
        body: JSON.stringify({
          title: newVidTitle.trim(),
          mediaUrl: uploaded.mediaUrl,
          storageProvider: uploaded.storageProvider,
          supabasePath: uploaded.supabasePath,
          storagePath: uploaded.storagePath,
          mimeType: uploaded.mimeType,
          fileSizeBytes: uploaded.fileSizeBytes,
          durationSeconds: dur,
          aspectWidth: w,
          aspectHeight: h,
          orientation,
          fileHash: uploaded.fileHash,
          p2pManifest: uploaded.p2pManifest,
          ...(newVidMode === 'scheduled'
            ? { cycleId: newVidCycleId, segmentNumber: Number(newVidSegment) }
            : {}),
        }),
      });

      const createdManifest = createdRes?.video?.p2pManifest || uploaded.p2pManifest;
      let seedSyncError: string | null = null;
      if (!createdManifest) {
        seedSyncError = 'El servidor no generó un manifiesto P2P válido para este video.';
      } else if (createdRes?.video && auth.currentUser) {
        try {
          const idToken = await auth.currentUser.getIdToken();
          await syncUploadedVideoToSeedStore({
            videoId: createdRes.video.videoId,
            localFile: newVidFile,
            serverChangedBytes: Boolean(uploaded.wasCompressed || uploaded.wasModified),
            seedSyncId: uploaded.seedSyncId,
            idToken,
            manifest: createdManifest,
            mimeType: createdRes.video.mimeType,
            durationSeconds: createdRes.video.durationSeconds,
            fileHash: createdRes.video.fileHash,
            endEpochMs: createdRes.video.endEpochMs,
          });
        } catch (seedErr) {
          seedSyncError = seedErr instanceof Error ? seedErr.message : String(seedErr);
          console.error('[TELLTV-P2P-SEED]', {
            videoId: createdRes.video.videoId,
            name: seedErr instanceof Error ? seedErr.name : undefined,
            error: seedSyncError,
          });
        }
      }

      setNewVidTitle('');
      setNewVidFile(null);
      setShowNewVideoForm(false);
      setBanner(
        seedSyncError
          ? {
              type: 'err',
              text: `Video guardado en servidor, pero la semilla P2P local NO pudo verificarse: ${seedSyncError}`,
            }
          : {
              type: 'ok',
              text:
                newVidMode === 'scheduled'
                  ? `Video subido, semilla P2P verificada y programado para ${newVidCycleId} · Turno #${newVidSegment}.`
                  : 'Video subido, semilla P2P verificada y guardado en biblioteca privada.',
            },
      );
      await loadCreatorData();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Error subiendo video.';
      setBanner({
        type: 'err',
        text: rawMsg.includes('[Ref:') ? rawMsg : `${rawMsg} [Ref: ${traceId}]`,
      });
    } finally {
      setNewVidBusy(false);
      setNewVidPercent(0);
      setNewVidStageInfo(null);
    }
  };

  const handleSaveVideoEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editVideoTarget) return;
    setBanner(null);
    try {
      const editedRes = await apiRequest<{ video?: VideoItem }>(
        `/api/creator/scheduled-videos/${encodeURIComponent(editVideoTarget.video.videoId)}`,
        {
          method: 'PATCH',
          requireAuth: true,
          body: JSON.stringify(
            editVideoTarget.mode === 'saved'
              ? { title: editVideoTarget.title.trim(), unassign: true }
              : {
                  title: editVideoTarget.title.trim(),
                  cycleId: editVideoTarget.cycleId,
                  segmentNumber: Number(editVideoTarget.segmentNumber),
                },
          ),
        },
      );
      if (editedRes?.video) {
        if (editVideoTarget.mode === 'saved') {
          await updateSeedVideoSchedule(editedRes.video.videoId, 0);
        } else {
          await updateSeedVideoSchedule(editedRes.video.videoId, editedRes.video.endEpochMs);
        }
        window.dispatchEvent(new CustomEvent('telltv:p2p-seed-updated'));
      }
      setBanner({ type: 'ok', text: 'Video programado actualizado correctamente.' });
      setEditVideoTarget(null);
      await loadCreatorData();
    } catch (err) {
      setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Error actualizando video.' });
    }
  };

  const handleReplaceAdminVideoFile = async (video: VideoItem, e: ChangeEvent<HTMLInputElement>) => {
    const chosen = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (!chosen) return;
    setBanner(null);
    setReplacingVideoId(video.videoId);
    setReplacePercent(0);
    setReplaceStageInfo(null);
    const traceId = createUploadTraceId();
    try {
      const probed = await probeLocalVideoFile(chosen);
      if (probed.durationSeconds > FREE_SEGMENT_DURATION_SECONDS + 1.5) {
        throw new Error(
          `El nuevo video dura ${probed.durationSeconds.toFixed(1)}s y supera los 60s permitidos.`,
        );
      }

      const uploaded = await uploadTempVideoToStorageOrServer({
        file: chosen,
        reservationId: 'admin_bank',
        cycleId: video.cycleId || data?.clock.cycleId || 'bank',
        segmentType: 'free',
        durationSeconds: probed.durationSeconds,
        isAdminLibrary: true,
        uploadTraceId: traceId,
        onProgress: (pct) => setReplacePercent(pct),
        onStageProgress: (info) => setReplaceStageInfo(info),
      });

      const w = uploaded.aspectWidth || probed.width;
      const h = uploaded.aspectHeight || probed.height;
      const dur = Math.min(FREE_SEGMENT_DURATION_SECONDS, uploaded.durationSeconds || probed.durationSeconds);

      const patchedRes = await apiRequest<{ video: VideoItem }>(
        `/api/creator/scheduled-videos/${encodeURIComponent(video.videoId)}`,
        {
          method: 'PATCH',
          requireAuth: true,
          uploadTraceId: traceId,
          body: JSON.stringify({
            mediaUrl: uploaded.mediaUrl,
            storageProvider: uploaded.storageProvider,
            supabasePath: uploaded.supabasePath,
            storagePath: uploaded.storagePath,
            mimeType: uploaded.mimeType,
            fileSizeBytes: uploaded.fileSizeBytes,
            durationSeconds: dur,
            aspectWidth: w,
            aspectHeight: h,
            orientation: h > w ? 'vertical' : w > h ? 'horizontal' : 'square',
            fileHash: uploaded.fileHash,
            p2pManifest: uploaded.p2pManifest,
          }),
        },
      );

      const patchedManifest = patchedRes?.video?.p2pManifest || uploaded.p2pManifest;
      let seedSyncError: string | null = null;
      if (!patchedManifest) {
        seedSyncError = 'El servidor no generó un manifiesto P2P válido para el archivo reemplazado.';
      } else if (patchedRes?.video && auth.currentUser) {
        try {
          const idToken = await auth.currentUser.getIdToken();
          await syncUploadedVideoToSeedStore({
            videoId: patchedRes.video.videoId,
            localFile: chosen,
            serverChangedBytes: Boolean(uploaded.wasCompressed || uploaded.wasModified),
            seedSyncId: uploaded.seedSyncId,
            idToken,
            manifest: patchedManifest,
            mimeType: patchedRes.video.mimeType,
            durationSeconds: patchedRes.video.durationSeconds,
            fileHash: patchedRes.video.fileHash,
            endEpochMs: patchedRes.video.endEpochMs,
          });
        } catch (seedErr) {
          seedSyncError = seedErr instanceof Error ? seedErr.message : String(seedErr);
          console.error('[TELLTV-P2P-SEED]', {
            videoId: patchedRes.video.videoId,
            name: seedErr instanceof Error ? seedErr.name : undefined,
            error: seedSyncError,
          });
        }
      }

      setBanner(
        seedSyncError
          ? {
              type: 'err',
              text: `Archivo de "${video.title}" reemplazado en servidor, pero la semilla P2P local NO pudo verificarse: ${seedSyncError}`,
            }
          : {
              type: 'ok',
              text: `Archivo de "${video.title}" reemplazado, semilla P2P verificada y video anterior purgado.`,
            },
      );
      await loadCreatorData();
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Error reemplazando archivo.';
      setBanner({
        type: 'err',
        text: rawMsg.includes('[Ref:') ? rawMsg : `${rawMsg} [Ref: ${traceId}]`,
      });
    } finally {
      setReplacingVideoId(null);
      setReplacePercent(0);
      setReplaceStageInfo(null);
    }
  };

  const handleDeleteAdminVideo = async (video: VideoItem) => {
    setBanner(null);
    try {
      await apiRequest(`/api/creator/scheduled-videos/${encodeURIComponent(video.videoId)}`, {
        method: 'DELETE',
        requireAuth: true,
      });
      void deleteSeedVideo(video.videoId);
      setConfirmDeleteVideoId(null);
      setBanner({
        type: 'ok',
        text: `Video "${video.title}" eliminado y espacio liberado.`,
      });
      await loadCreatorData();
    } catch (err) {
      setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Error eliminando video.' });
    }
  };

  const handleRunDiagnosticsScan = async (probeExternal = true) => {
    setDiagBusy(true);
    setBanner(null);
    try {
      const [res, avRes] = await Promise.all([
        apiRequest<{ ok: boolean; report: DiagnosticsReportState }>(
          `/api/creator/diagnostics?probeExternal=${probeExternal ? 'true' : 'false'}`,
          { requireAuth: true },
        ),
        apiRequest<AvatarStorageStatusResponse>('/api/creator/avatars/status', {
          requireAuth: true,
        }).catch(() => null),
      ]);
      setDiagReport(res.report);
      if (avRes?.ok) {
        setAvatarStatus(avRes);
      }
    } catch (err) {
      setBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error ejecutando escaneo de diagnóstico.',
      });
    } finally {
      setDiagBusy(false);
    }
  };

  const handleMigrateAvatars = async (includeOAuth: boolean) => {
    setAvatarMigrateBusy(true);
    setBanner(null);
    setAvatarMigrateSummary(null);
    try {
      const migRes = await apiRequest<{
        ok: boolean;
        bucket: string;
        migratedCount: number;
        alreadySupabaseCount: number;
        preservedOAuthCount: number;
        skippedCount: number;
        failedCount: number;
      }>('/api/creator/avatars/migrate', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({ includeOAuth }),
      });
      const summary = `${t.creator.avatarMigrationSummaryPrefix} migrated=${migRes.migratedCount ?? 0}, supabase=${migRes.alreadySupabaseCount ?? 0}, oauth=${migRes.preservedOAuthCount ?? 0}, skipped=${migRes.skippedCount ?? 0}, failed=${migRes.failedCount ?? 0}.`;
      setAvatarMigrateSummary(summary);
      setBanner({ type: 'ok', text: summary });
      await handleRunDiagnosticsScan(true);
    } catch (err) {
      setBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error migrando fotografías de perfil.',
      });
    } finally {
      setAvatarMigrateBusy(false);
    }
  };

  const handleRunSafeRepairs = async () => {
    setDiagBusy(true);
    setBanner(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        repair: {
          actionsApplied: {
            purgedExpiredOtps: number;
            abortedStaleUploadSessions: number;
            removedOrphanPartials: number;
            expiredOrphanVideos: number;
            cleanedDeletedAccountLeaks: number;
            sweepSummary: {
              verifiedDeletedCount: number;
              systemVerifiedCount: number;
            };
          };
          after: DiagnosticsReportState;
        };
      }>('/api/creator/diagnostics/repair', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({ probeExternal: true }),
      });
      setDiagReport(res.repair.after);
      const a = res.repair.actionsApplied;
      const summary = `Reparación segura aplicada: OTPs=${a.purgedExpiredOtps}, sesiones=${a.abortedStaleUploadSessions}, parciales=${a.removedOrphanPartials}, videos=${a.expiredOrphanVideos}, fugas=${a.cleanedDeletedAccountLeaks}, eliminaciones verificadas=${a.sweepSummary.verifiedDeletedCount + a.sweepSummary.systemVerifiedCount}.`;
      setLastRepairSummary(summary);
      setBanner({ type: 'ok', text: summary });
    } catch (err) {
      setBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error ejecutando reparación segura.',
      });
    } finally {
      setDiagBusy(false);
    }
  };

  const handleCreateIncident = async (e: FormEvent) => {
    e.preventDefault();
    setBanner(null);
    try {
      await apiRequest('/api/creator/incidents', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({
          title: incTitle,
          category: incCategory,
          severity: incSeverity,
          description: incDesc,
        }),
      });
      setIncTitle('');
      setIncDesc('');
      setBanner({ type: 'ok', text: 'Incidencia registrada.' });
      await loadCreatorData();
    } catch (err) {
      setBanner({ type: 'err', text: err instanceof Error ? err.message : 'Error creando incidencia.' });
    }
  };

  const visibleCalendarSlots = useMemo(() => {
    if (!calendarData?.slots) return [];
    const range = slotRanges[calRangeIndex] || slotRanges[0];
    return calendarData.slots.filter((s) => {
      if (s.segmentNumber < range.start || s.segmentNumber > range.end) return false;
      if (calStatusFilter === 'available') return !s.reservation && !s.isPast;
      if (calStatusFilter === 'occupied') return Boolean(s.reservation);
      if (calStatusFilter === 'admin') return Boolean(s.reservation?.isAdminReservation);
      return true;
    });
  }, [calRangeIndex, calStatusFilter, calendarData?.slots, slotRanges]);

  const calendarLeadingEmptyDays = useMemo(() => {
    const first = calendarData?.days?.[0]?.cycleId;
    if (!first) return 0;
    const [y, m, d] = first.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  }, [calendarData?.days]);

  const filteredScheduledVideos = useMemo(() => {
    const list = scheduledVideos.length > 0 ? scheduledVideos : data?.adminScheduledVideos || [];
    if (videoFilter === 'all') return list;
    return list.filter((v) => {
      if (videoFilter === 'scheduled') {
        return v.status === 'scheduled' || v.status === 'approved';
      }
      return v.status === videoFilter;
    });
  }, [data?.adminScheduledVideos, scheduledVideos, videoFilter]);

  if (!authReady) {
    return (
      <div className="min-h-dvh bg-slate-50 flex items-center justify-center text-slate-600 text-sm">
        {t.creator.booting}
      </div>
    );
  }

  const isAuthorizedCreator = Boolean(
    firebaseUser &&
      firebaseUser.emailVerified &&
      firebaseUser.email?.trim().toLowerCase() === 'delaguila2997@gmail.com' &&
      isAdmin,
  );

  if (!firebaseUser || !isAuthorizedCreator) {
    return (
      <div className="min-h-dvh bg-slate-50 text-slate-900 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 space-y-5">
          <div className="flex items-center justify-between gap-2">
            <TellTvLogo size="sm" variant="light" />
            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-lg border border-slate-200 p-0.5 text-[11px] font-semibold">
                {(['en', 'es'] as const).map((code) => (
                  <button
                    key={code}
                    type="button"
                    onClick={() => void setLanguage(code)}
                    className={`px-2 py-0.5 rounded-md ${
                      lang === code ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {code.toUpperCase()}
                  </button>
                ))}
              </div>
              <span className="text-xs font-mono font-semibold text-slate-500">
                {t.creator.consoleBadge}
              </span>
            </div>
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-display font-bold text-slate-900">
              {firebaseUser ? t.creator.deniedTitle : t.creator.authTitle}
            </h1>
            <p className="text-sm text-slate-600">
              {firebaseUser ? t.creator.deniedDesc : t.creator.authDesc}
            </p>
          </div>
          {adminAuthError && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
              {adminAuthError}
            </div>
          )}
          <div className="space-y-3">
            {!firebaseUser ? (
              <>
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setAdminAuthError(null);
                    setAdminAuthBusy(true);
                    try {
                      await signInEmail(adminEmail, adminPassword);
                    } catch (err) {
                      setAdminAuthError(
                        err instanceof Error ? err.message : t.auth.loginFallbackError,
                      );
                    } finally {
                      setAdminAuthBusy(false);
                    }
                  }}
                  className="space-y-2.5"
                >
                  <input
                    type="email"
                    required
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                    placeholder={t.creator.adminEmailPlaceholder}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm text-slate-900"
                  />
                  <input
                    type="password"
                    required
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    placeholder={t.creator.passwordPlaceholder}
                    className="w-full min-h-[44px] rounded-xl border border-slate-300 px-3 text-sm text-slate-900"
                  />
                  <button
                    type="submit"
                    disabled={adminAuthBusy}
                    className="w-full min-h-[46px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold disabled:opacity-50"
                  >
                    {adminAuthBusy ? t.creator.verifying : t.creator.enterEmailPassword}
                  </button>
                </form>
                <button
                  type="button"
                  disabled={adminAuthBusy}
                  onClick={async () => {
                    setAdminAuthError(null);
                    setAdminAuthBusy(true);
                    try {
                      await signInGoogle();
                    } catch (err) {
                      setAdminAuthError(
                        err instanceof Error ? err.message : t.auth.googleNotEnabled,
                      );
                    } finally {
                      setAdminAuthBusy(false);
                    }
                  }}
                  className="w-full min-h-[44px] rounded-xl border border-slate-300 hover:bg-slate-50 text-slate-800 text-sm font-semibold"
                >
                  {t.creator.signInWithGoogle}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void logOut()}
                className="w-full min-h-[44px] rounded-xl bg-slate-900 text-white text-sm font-semibold"
              >
                {t.common.signOut}
              </button>
            )}
            <button
              type="button"
              onClick={onOpenPublicApp}
              className="w-full min-h-[44px] rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-medium"
            >
              {t.creator.backToTellTv}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const navItems: Array<{ id: CreatorSection; label: string; icon: typeof LayoutDashboard }> = [
    { id: 'overview', label: t.creator.navOverview, icon: LayoutDashboard },
    { id: 'calendar', label: `${t.creator.navCalendar} (${TOTAL_DAILY_SEGMENTS})`, icon: CalendarDays },
    { id: 'scheduled_videos', label: t.creator.navScheduledVideos, icon: Film },
    { id: 'users', label: t.creator.navUsers, icon: Users },
    { id: 'reservations', label: t.creator.navReservations, icon: Tv },
    { id: 'incidents', label: t.creator.navIncidents, icon: AlertOctagon },
    { id: 'diagnostics', label: t.creator.navDiagnostics, icon: Wrench },
  ];

  const currentNav = navItems.find((n) => n.id === section);

  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="w-full lg:w-64 bg-slate-900 text-slate-100 shrink-0 flex flex-col justify-between border-b lg:border-b-0 lg:border-r border-slate-800">
        <div className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <TellTvLogo size="sm" variant="dark" />
              <p className="text-[11px] font-mono text-slate-400 mt-1">TELL TV CREATOR</p>
            </div>
          </div>

          <nav className="flex lg:flex-col gap-1 overflow-x-auto pb-1 lg:pb-0">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className={`min-h-[40px] px-3 rounded-lg text-xs font-medium flex items-center gap-2.5 whitespace-nowrap shrink-0 transition-colors ${
                    active ? 'bg-red-600 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="hidden lg:block p-4 border-t border-slate-800 space-y-2">
          <p className="text-xs text-slate-400 truncate">{firebaseUser.email}</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onOpenPublicApp}
              className="flex-1 min-h-[36px] rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-white"
            >
              {t.creator.viewTellTv}
            </button>
            <button
              type="button"
              onClick={() => void logOut()}
              aria-label={t.common.signOut}
              className="min-h-[36px] min-w-[36px] rounded-lg bg-slate-800 hover:bg-slate-700 flex items-center justify-center text-slate-300"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 bg-white border-b border-slate-200 px-6 flex items-center justify-between gap-4">
          <div className="text-sm font-medium text-slate-600 truncate">
            TELL TV CREATOR / <span className="text-slate-900 font-semibold">{currentNav?.label}</span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span className="hidden sm:inline text-xs font-mono text-slate-500 tabular-nums">
              {data?.clock.guatemalaTimeLabel || '—'} · {t.creator.slotShort} #{data?.clock.currentSegmentNumber || 0}
            </span>
            <div className="inline-flex rounded-lg border border-slate-200 p-0.5 text-[11px] font-semibold">
              {(['en', 'es'] as const).map((code) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => void setLanguage(code)}
                  className={`px-2 py-1 rounded-md ${
                    lang === code ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {code.toUpperCase()}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void loadCreatorData()}
              className="min-h-[36px] px-3 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{loading ? t.common.refreshing : t.common.refresh}</span>
            </button>
          </div>
        </header>

        <main className="p-6 max-w-7xl w-full mx-auto space-y-6">
          {banner && (
            <div
              className={`rounded-xl border p-3.5 text-sm ${
                banner.type === 'ok'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-red-200 bg-red-50 text-red-800'
              }`}
            >
              {banner.text}
            </div>
          )}

          {/* 1. OVERVIEW */}
          {section === 'overview' && data && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {[
                  { label: t.creator.kpiActiveReservations, val: `${data.stats.cycleReservations} / ${TOTAL_DAILY_SEGMENTS}` },
                  {
                    label: t.creator.kpiAdminVideos,
                    val: data.stats.adminScheduledCount ?? scheduledVideos.length,
                  },
                  { label: t.creator.kpiActiveUsers, val: data.stats.activeUsers },
                  { label: t.creator.kpiOpenIncidents, val: data.stats.openIncidents },
                ].map((kpi) => (
                  <div key={kpi.label} className="bg-white border border-slate-200 rounded-xl p-4">
                    <p className="text-xs text-slate-500">{kpi.label}</p>
                    <p className="text-2xl font-mono font-bold text-slate-900 tabular-nums mt-1">{kpi.val}</p>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-900">{t.creator.officialCycleStateTitle}</h2>
                  <div className="text-xs text-slate-600 space-y-1.5 font-mono">
                    <p>{t.creator.cycleLabel} {data.clock.cycleId} (12:03 PM – 12:00 PM +1d)</p>
                    <p>{t.creator.phaseLabel} {data.clock.phase === 'live' ? t.creator.phaseLive : t.creator.phaseTransition}</p>
                    <p>{t.creator.currentSlotLabel} #{data.clock.currentSegmentNumber} / {TOTAL_DAILY_SEGMENTS} ({t.common.minutes3})</p>
                    <p>
                      {t.creator.videoStorageLabel}{' '}
                      <span className={data.supabaseConfigured ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                        {data.supabaseConfigured ? t.creator.supabaseConnected : t.creator.localBackup}
                      </span>
                    </p>
                  </div>
                </section>

                <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-900">{t.creator.recentActivityTitle}</h2>
                  <div className="divide-y divide-slate-100 max-h-52 overflow-y-auto">
                    {data.activityLogs.slice(0, 8).map((log) => (
                      <div key={log.id} className="py-2 text-xs flex justify-between gap-3">
                        <div className="min-w-0">
                          <span className="font-semibold text-slate-800">{log.action}</span>{' '}
                          <span className="text-slate-500">— {log.details}</span>
                        </div>
                        <span className="font-mono text-slate-400 shrink-0">
                          {new Date(log.createdAt).toLocaleTimeString()}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            </div>
          )}

          {/* 2. PRIVATE MONTHLY CALENDAR + 1,437 SLOTS */}
          {section === 'calendar' && (
            <div className="space-y-6">
              <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      {t.creator.privateCalendarTitle}
                    </h2>
                    <p className="text-xs text-slate-500">
                      {t.creator.privateCalendarDesc}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => calMonth && void handleSelectCalendarDay(shiftMonth(calMonth, -1), `${shiftMonth(calMonth, -1)}-01`)}
                      className="min-h-[36px] min-w-[36px] rounded-lg border border-slate-200 hover:bg-slate-50 flex items-center justify-center"
                      aria-label={t.creator.prevMonthAria}
                    >
                      <ChevronLeft className="w-4 h-4" />
                    </button>
                    <input
                      type="month"
                      value={calMonth}
                      onChange={(e) => {
                        if (e.target.value) {
                          void handleSelectCalendarDay(e.target.value, `${e.target.value}-01`);
                        }
                      }}
                      className="min-h-[36px] px-2.5 rounded-lg border border-slate-300 text-xs font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => calMonth && void handleSelectCalendarDay(shiftMonth(calMonth, 1), `${shiftMonth(calMonth, 1)}-01`)}
                      className="min-h-[36px] min-w-[36px] rounded-lg border border-slate-200 hover:bg-slate-50 flex items-center justify-center"
                      aria-label={t.creator.nextMonthAria}
                    >
                      <ChevronRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* Monthly Grid */}
                {calendarData && (
                  <div className="space-y-1.5">
                    <div className="grid grid-cols-7 gap-1.5 text-center text-[11px] font-semibold text-slate-500">
                      {t.creator.weekdays.map((d) => (
                        <div key={d} className="py-1">{d}</div>
                      ))}
                    </div>
                    <div className="grid grid-cols-7 gap-1.5">
                      {Array.from({ length: calendarLeadingEmptyDays }).map((_, i) => (
                        <div key={`empty-${i}`} className="h-16 rounded-lg bg-slate-50/50" />
                      ))}
                      {calendarData.days.map((day) => {
                        const isSelected = day.cycleId === calDate;
                        const dayNum = day.cycleId.slice(-2);
                        return (
                          <button
                            key={day.cycleId}
                            type="button"
                            onClick={() => void handleSelectCalendarDay(calMonth, day.cycleId)}
                            className={`h-16 rounded-lg border p-1.5 text-left flex flex-col justify-between transition-colors ${
                              isSelected
                                ? 'border-slate-900 bg-slate-900 text-white'
                                : day.isToday
                                ? 'border-red-300 bg-red-50/60 hover:bg-red-50'
                                : day.isPast
                                ? 'border-slate-100 bg-slate-50 text-slate-400 hover:bg-slate-100'
                                : 'border-slate-200 bg-white hover:bg-slate-50'
                            }`}
                          >
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-mono font-bold">{dayNum}</span>
                              {day.isToday && (
                                <span className={`text-[9px] font-semibold ${isSelected ? 'text-red-300' : 'text-red-600'}`}>
                                  {t.creator.todayBadge}
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] font-mono leading-tight">
                              <p className={isSelected ? 'text-emerald-300' : 'text-emerald-700'}>
                                {day.availableCount} {t.creator.availShort}
                              </p>
                              {day.reservedCount > 0 && (
                                <p className={isSelected ? 'text-amber-300' : 'text-amber-700'}>
                                  {day.reservedCount} {t.creator.resShort}
                                </p>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Selected Day 1,437 Slots */}
              {calendarData && (
                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">
                        {t.creator.selectedDayLabel} {calendarData.selectedDate} · {calendarData.periodLabel.replace(/\s*GT\b/gi, '')}
                      </h3>
                      <p className="text-xs text-slate-500">
                        {t.creator.showingSlotsCount} ({visibleCalendarSlots.length})
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {[
                        { id: 'all', label: t.creator.filterAll },
                        { id: 'available', label: t.creator.filterAvailable },
                        { id: 'occupied', label: t.creator.filterOccupied },
                        { id: 'admin', label: t.creator.filterAdminOnly },
                      ].map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setCalStatusFilter(f.id as typeof calStatusFilter)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-semibold border ${
                            calStatusFilter === f.id
                              ? 'bg-red-600 text-white border-red-600'
                              : 'bg-white text-slate-600 border-slate-200'
                          }`}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {slotRanges.map((r, i) => (
                      <button
                        key={r.label}
                        type="button"
                        onClick={() => setCalRangeIndex(i)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-mono border ${
                          calRangeIndex === i
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-600 border-slate-200'
                        }`}
                      >
                        {r.label}
                      </button>
                    ))}
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200 text-slate-500">
                        <tr>
                          <th className="py-2 pr-3">{t.creator.colSlot}</th>
                          <th className="py-2 pr-3">{t.creator.colDateSchedule}</th>
                          <th className="py-2 pr-3">{t.creator.colStatus}</th>
                          <th className="py-2 pr-3">{t.creator.colCreatorVideo}</th>
                          <th className="py-2">{t.creator.colActions}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {visibleCalendarSlots.map((s) => {
                          const r = s.reservation;
                          const canReschedule =
                            r && r.status !== 'cancelled' && r.status !== 'broadcasted' && r.status !== 'expired';
                          return (
                            <tr key={s.segmentNumber} className="hover:bg-slate-50">
                              <td className="py-2 pr-3 font-mono tabular-nums font-semibold">
                                #{String(s.segmentNumber).padStart(3, '0')}
                              </td>
                              <td className="py-2 pr-3 font-mono tabular-nums">
                                {s.slotDateGt} · {s.startTimeGtLabel.slice(0, 5)}–{s.endTimeGtLabel.slice(0, 5)}
                              </td>
                              <td className="py-2 pr-3">
                                {r ? (
                                  <span className="font-medium text-amber-700">
                                    {translateVideoStatusLabel(r.status, r.videoStatusLabel, lang)}
                                    {r.isAdminReservation ? ` (${t.creator.originAdmin})` : ''}
                                  </span>
                                ) : s.isPast ? (
                                  <span className="text-slate-400">{t.creator.expiredStatus}</span>
                                ) : (
                                  <span className="text-emerald-700 font-medium">{t.creator.availableStatus}</span>
                                )}
                              </td>
                              <td className="py-2 pr-3 text-slate-700">
                                {r
                                  ? `@${r.username}${r.videoTitle ? ` · ${r.videoTitle}` : ''}`
                                  : '—'}
                              </td>
                              <td className="py-2">
                                <div className="flex items-center gap-2">
                                  {!r && !s.isPast && (
                                    <button
                                      type="button"
                                      disabled={calReservingSeg === s.segmentNumber}
                                      onClick={() => void handleAdminReserveSlot(s.cycleId, s.segmentNumber)}
                                      className="px-2.5 py-1 rounded bg-slate-900 hover:bg-slate-800 text-white font-semibold text-[11px]"
                                    >
                                      {calReservingSeg === s.segmentNumber ? t.creator.reservingBtn : t.creator.reserveAdminBtn}
                                    </button>
                                  )}
                                  {r?.moderationPreviewUrl && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setPreviewMedia({
                                          title: r.videoTitle || `${t.creator.slotShort} #${s.segmentNumber}`,
                                          subtitle: `${s.cycleId} · ${t.creator.slotShort} #${s.segmentNumber}`,
                                          url: r.moderationPreviewUrl!,
                                        })
                                      }
                                      className="px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-100 text-slate-800 text-[11px] inline-flex items-center gap-1"
                                    >
                                      <Play className="w-3 h-3" /> {t.creator.viewBtn}
                                    </button>
                                  )}
                                  {canReschedule && r && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setRescheduleTarget({
                                          reservationId: r.reservationId,
                                          currentCycleId: s.cycleId,
                                          currentSegment: s.segmentNumber,
                                          targetCycleId: s.cycleId,
                                          targetSegment: s.segmentNumber,
                                        })
                                      }
                                      className="px-2.5 py-1 rounded border border-slate-300 hover:bg-slate-100 text-slate-700 text-[11px]"
                                    >
                                      {t.creator.rescheduleBtn}
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 3. VIDEOS PROGRAMADOS (ADMIN BANK + FUTURE SCHEDULER) */}
          {section === 'scheduled_videos' && (
            <div className="space-y-5">
              <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">{t.creator.scheduledVideosTitle}</h2>
                  <p className="text-xs text-slate-500">
                    {t.creator.scheduledVideosDesc}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowNewVideoForm((v) => !v)}
                  className="min-h-[38px] px-4 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Plus className="w-4 h-4" />
                  <span>{showNewVideoForm ? t.creator.closeFormBtn : t.creator.uploadVideoBtn}</span>
                </button>
              </div>

              {showNewVideoForm && (
                <form
                  onSubmit={handleCreateAdminVideo}
                  className="bg-white border border-slate-200 rounded-xl p-4 space-y-4"
                >
                  <h3 className="text-sm font-semibold text-slate-900">
                    {t.creator.newAdminVideoTitle}
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-slate-700">{t.creator.titleLabel}</label>
                      <input
                        type="text"
                        required
                        maxLength={140}
                        value={newVidTitle}
                        onChange={(e) => setNewVidTitle(e.target.value)}
                        placeholder={t.creator.titlePlaceholder}
                        className="w-full min-h-[40px] rounded-lg border border-slate-300 px-3 text-xs"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-slate-700">{t.creator.videoFileLabel}</label>
                      <input
                        type="file"
                        required
                        accept="video/*,.mp4,.mov,.m4v,.webm,.3gp,.mkv,.avi"
                        onChange={(e) => {
                          const f = e.target.files?.[0] || null;
                          setNewVidFile(f);
                          if (f && !newVidTitle) {
                            setNewVidTitle(f.name.replace(/\.[^/.]+$/, '').slice(0, 100));
                          }
                        }}
                        className="w-full text-xs border border-slate-300 rounded-lg p-2 bg-slate-50"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        checked={newVidMode === 'saved'}
                        onChange={() => setNewVidMode('saved')}
                      />
                      <span>{t.creator.saveWithoutDate}</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        checked={newVidMode === 'scheduled'}
                        onChange={() => setNewVidMode('scheduled')}
                      />
                      <span>{t.creator.scheduleDirect}</span>
                    </label>
                  </div>

                  {newVidMode === 'scheduled' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-slate-700">{t.creator.cycleDateLabel}</label>
                        <input
                          type="date"
                          required
                          min={data?.clock.cycleId}
                          value={newVidCycleId}
                          onChange={(e) => setNewVidCycleId(e.target.value)}
                          className="w-full min-h-[40px] rounded-lg border border-slate-300 px-3 text-xs font-mono"
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="text-xs font-medium text-slate-700">{t.creator.slotNumberLabel} (1–{TOTAL_DAILY_SEGMENTS})</label>
                        <input
                          type="number"
                          required
                          min={1}
                          max={TOTAL_DAILY_SEGMENTS}
                          value={newVidSegment}
                          onChange={(e) => setNewVidSegment(Number(e.target.value))}
                          className="w-full min-h-[40px] rounded-lg border border-slate-300 px-3 text-xs font-mono"
                        />
                      </div>
                    </div>
                  )}

                  {newVidBusy && (
                    <div className="space-y-1">
                      <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all ${
                            newVidStageInfo?.stage === 'compressing' ? 'bg-amber-500' : 'bg-red-600'
                          }`}
                          style={{
                            width: `${
                              newVidStageInfo?.stage === 'compressing'
                                ? newVidStageInfo.compressionPercent
                                : newVidStageInfo?.stage === 'uploading_storage'
                                ? 100
                                : newVidPercent
                            }%`,
                          }}
                        />
                      </div>
                      <p className="text-[11px] font-mono text-slate-600">
                        {newVidStageInfo?.stage === 'compressing'
                          ? `${t.creator.compressingPct} ${newVidStageInfo.compressionPercent}%${
                              newVidStageInfo.compressionPass && newVidStageInfo.totalPasses
                                ? ` (${newVidStageInfo.compressionPass}/${newVidStageInfo.totalPasses})`
                                : ''
                            }`
                          : newVidStageInfo?.stage === 'uploading_storage'
                          ? t.creator.savingStorageLabel
                          : `${t.creator.uploadingPct} ${newVidPercent}%`}
                      </p>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={newVidBusy || !newVidFile || !newVidTitle.trim()}
                    className="min-h-[40px] px-4 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold disabled:opacity-50"
                  >
                    {newVidBusy
                      ? t.creator.uploadingOptimizingBtn
                      : newVidMode === 'scheduled'
                      ? t.creator.uploadAndScheduleBtn
                      : t.creator.uploadAndSaveBtn}
                  </button>
                </form>
              )}

              {/* Filters */}
              <div className="flex flex-wrap items-center gap-1.5">
                {[
                  { id: 'all', label: t.creator.filterAll },
                  { id: 'saved', label: translateVideoStatusLabel('saved', undefined, lang) },
                  { id: 'scheduled', label: translateVideoStatusLabel('scheduled', undefined, lang) },
                  { id: 'pending_broadcast', label: translateVideoStatusLabel('pending_broadcast', undefined, lang) },
                  { id: 'broadcasted', label: translateVideoStatusLabel('broadcasted', undefined, lang) },
                  { id: 'cancelled', label: translateVideoStatusLabel('cancelled', undefined, lang) },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setVideoFilter(f.id as typeof videoFilter)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border ${
                      videoFilter === f.id
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {filteredScheduledVideos.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-xs text-slate-500">
                  {t.creator.noVideosInCategory}
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  {filteredScheduledVideos.map((v) => {
                    const badge = getLocalizedStatusBadge(v, lang);
                    const isReplacing = replacingVideoId === v.videoId;
                    const isConfirmingDel = confirmDeleteVideoId === v.videoId;
                    const canReplaceOrEdit = v.status !== 'broadcasted' && v.status !== 'cancelled';

                    return (
                      <div key={v.videoId} className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <h3 className="text-sm font-semibold text-slate-900 truncate">{v.title}</h3>
                            <p className="text-xs text-slate-500 font-mono">
                              {v.cycleId && v.segmentNumber > 0
                                ? `${v.cycleId} · ${t.creator.slotShort} #${String(v.segmentNumber).padStart(3, '0')}`
                                : t.creator.noDateAssigned}{' '}
                              · {Math.round(v.durationSeconds)}s ·{' '}
                              {v.storageProvider === 'supabase' ? 'Supabase' : 'Local'}
                            </p>
                          </div>
                          <span className={`px-2 py-0.5 rounded text-[11px] font-semibold shrink-0 ${badge.className}`}>
                            {badge.label}
                          </span>
                        </div>

                        {isReplacing && (
                          <p className="text-xs font-mono text-red-600">
                            {replaceStageInfo?.stage === 'compressing'
                              ? `${t.creator.compressingPct} ${replaceStageInfo.compressionPercent}%...`
                              : replaceStageInfo?.stage === 'uploading_storage'
                              ? t.creator.savingStorageLabel
                              : `${t.creator.replacingPrivatePct} (${replacePercent}%)...`}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {v.moderationPreviewUrl && v.status !== 'cancelled' && v.status !== 'broadcasted' && (
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewMedia({
                                  title: v.title,
                                  subtitle:
                                    v.cycleId && v.segmentNumber > 0
                                      ? `${v.cycleId} · ${t.creator.slotShort} #${v.segmentNumber}`
                                      : t.creator.savedInLibrary,
                                  url: v.moderationPreviewUrl!,
                                })
                              }
                              className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1"
                            >
                              <Play className="w-3.5 h-3.5" /> {t.turnos.previewBtn}
                            </button>
                          )}

                          {canReplaceOrEdit && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  setEditVideoTarget({
                                    video: v,
                                    title: v.title,
                                    mode: v.cycleId && v.segmentNumber > 0 ? 'scheduled' : 'saved',
                                    cycleId: v.cycleId || data?.clock.cycleId || '',
                                    segmentNumber: v.segmentNumber > 0 ? v.segmentNumber : 1,
                                  })
                                }
                                className="px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center gap-1"
                              >
                                <Edit3 className="w-3.5 h-3.5" /> {t.creator.editScheduleBtn}
                              </button>

                              <label className="px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50 text-slate-800 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer">
                                <Upload className="w-3.5 h-3.5" />
                                <span>{t.creator.replaceBtn}</span>
                                <input
                                  type="file"
                                  accept="video/*,.mp4,.mov,.m4v,.webm,.3gp,.mkv,.avi"
                                  disabled={isReplacing}
                                  onChange={(e) => void handleReplaceAdminVideoFile(v, e)}
                                  className="sr-only"
                                />
                              </label>
                            </>
                          )}

                          {isConfirmingDel ? (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleDeleteAdminVideo(v)}
                                className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold"
                              >
                                {t.creator.confirmDeleteBtn}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteVideoId(null)}
                                className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs"
                              >
                                {t.common.cancel}
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteVideoId(v.videoId)}
                              className="px-3 py-1.5 rounded-lg border border-red-200 text-red-700 hover:bg-red-50 text-xs font-semibold inline-flex items-center gap-1"
                            >
                              <Trash2 className="w-3.5 h-3.5" /> {t.creator.deleteBtn}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* 4. USERS & CHANNELS */}
          {section === 'users' && data && (
            <div className="bg-white border border-slate-200 rounded-xl p-4 overflow-x-auto space-y-3">
              <p className="text-xs text-slate-500">
                {t.creator.usersCountLabel} ({data.users.length} / {firestoreUsers.length})
              </p>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="py-2 pr-3">{t.creator.colUser}</th>
                    <th className="py-2 pr-3">{t.creator.colPublicChannel}</th>
                    <th className="py-2 pr-3">{t.creator.colFullName}</th>
                    <th className="py-2 pr-3">{t.creator.colStatus}</th>
                    <th className="py-2">{t.creator.colAction}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.users.map((u) => (
                    <tr key={u.uid}>
                      <td className="py-2.5 pr-3 font-semibold">@{u.username}</td>
                      <td className="py-2.5 pr-3 font-mono">{u.channelName}</td>
                      <td className="py-2.5 pr-3">{u.fullName || '—'}</td>
                      <td className="py-2.5 pr-3">{u.status}</td>
                      <td className="py-2.5">
                        {u.status !== 'deleted' && (
                          <button
                            type="button"
                            onClick={async () => {
                              await apiRequest(`/api/creator/users/${u.uid}/status`, {
                                method: 'POST',
                                requireAuth: true,
                                body: JSON.stringify({
                                  status: u.status === 'active' ? 'suspended' : 'active',
                                }),
                              });
                              await loadCreatorData();
                            }}
                            className="px-2.5 py-1 rounded border border-slate-200 hover:bg-slate-50 text-xs"
                          >
                            {u.status === 'active' ? t.creator.suspendBtn : t.creator.reactivateBtn}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 5. RESERVATIONS */}
          {section === 'reservations' && data && (
            <div className="bg-white border border-slate-200 rounded-xl p-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-slate-500">
                  <tr>
                    <th className="py-2 pr-3">{t.creator.colCycleSlot}</th>
                    <th className="py-2 pr-3">{t.creator.colUser}</th>
                    <th className="py-2 pr-3">{t.creator.colOrigin}</th>
                    <th className="py-2 pr-3">{t.creator.colStatus}</th>
                    <th className="py-2">{t.creator.colAction}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.reservations.map((r) => (
                    <tr key={r.reservationId}>
                      <td className="py-2.5 pr-3 font-mono">
                        {r.cycleId} · #{String(r.segmentNumber).padStart(3, '0')}
                      </td>
                      <td className="py-2.5 pr-3">@{r.username}</td>
                      <td className="py-2.5 pr-3">
                        {r.isAdminReservation ? t.creator.originAdmin : t.creator.originUser}
                      </td>
                      <td className="py-2.5 pr-3 font-medium">
                        {translateReservationStatus(r.status, lang)}
                      </td>
                      <td className="py-2.5">
                        {r.status !== 'cancelled' && r.status !== 'broadcasted' && r.status !== 'expired' && (
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() =>
                                setRescheduleTarget({
                                  reservationId: r.reservationId,
                                  currentCycleId: r.cycleId,
                                  currentSegment: r.segmentNumber,
                                  targetCycleId: r.cycleId,
                                  targetSegment: r.segmentNumber,
                                })
                              }
                              className="text-slate-700 hover:underline"
                            >
                              {t.creator.rescheduleBtn}
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                await apiRequest('/api/reservations/cancel', {
                                  method: 'POST',
                                  requireAuth: true,
                                  body: JSON.stringify({ reservationId: r.reservationId }),
                                });
                                await loadCreatorData();
                              }}
                              className="text-red-600 hover:underline"
                            >
                              {t.common.cancel}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 6. INCIDENTS & ACTIVITY LOG */}
          {section === 'incidents' && data && (
            <div className="space-y-6">
              <form
                onSubmit={handleCreateIncident}
                className="bg-white border border-slate-200 rounded-xl p-4 space-y-3"
              >
                <h2 className="text-sm font-semibold text-slate-900">{t.creator.registerIncidentTitle}</h2>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <input
                    type="text"
                    required
                    value={incTitle}
                    onChange={(e) => setIncTitle(e.target.value)}
                    placeholder={t.creator.incidentTitlePlaceholder}
                    className="min-h-[40px] rounded-lg border border-slate-300 px-3 text-xs"
                  />
                  <select
                    value={incCategory}
                    onChange={(e) => setIncCategory(e.target.value as typeof incCategory)}
                    className="min-h-[40px] rounded-lg border border-slate-300 px-3 text-xs"
                  >
                    <option value="broadcast">{t.creator.catBroadcast}</option>
                    <option value="security">{t.creator.catSecurity}</option>
                    <option value="system">{t.creator.catSystem}</option>
                  </select>
                  <select
                    value={incSeverity}
                    onChange={(e) => setIncSeverity(e.target.value as typeof incSeverity)}
                    className="min-h-[40px] rounded-lg border border-slate-300 px-3 text-xs"
                  >
                    <option value="low">{t.creator.sevLow}</option>
                    <option value="medium">{t.creator.sevMedium}</option>
                    <option value="high">{t.creator.sevHigh}</option>
                    <option value="critical">{t.creator.sevCritical}</option>
                  </select>
                </div>
                <textarea
                  rows={2}
                  required
                  value={incDesc}
                  onChange={(e) => setIncDesc(e.target.value)}
                  placeholder={t.creator.incidentDescPlaceholder}
                  className="w-full rounded-lg border border-slate-300 p-3 text-xs"
                />
                <button
                  type="submit"
                  className="min-h-[40px] px-4 rounded-lg bg-slate-900 text-white text-xs font-semibold"
                >
                  {t.creator.registerIncidentBtn}
                </button>
              </form>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">{t.creator.incidentsTitle}</h3>
                  <div className="divide-y divide-slate-100 text-xs">
                    {data.incidents.length === 0 ? (
                      <p className="text-slate-500">{t.creator.noIncidents}</p>
                    ) : (
                      data.incidents.map((inc) => (
                        <div key={inc.id} className="py-2.5 flex items-start justify-between gap-3">
                          <div>
                            <p className="font-semibold text-slate-900">
                              {inc.title} ({inc.severity})
                            </p>
                            <p className="text-slate-600">{inc.description}</p>
                          </div>
                          {inc.status !== 'resolved' ? (
                            <button
                              type="button"
                              onClick={async () => {
                                await apiRequest(`/api/creator/incidents/${inc.id}`, {
                                  method: 'PATCH',
                                  requireAuth: true,
                                  body: JSON.stringify({ status: 'resolved' }),
                                });
                                await loadCreatorData();
                              }}
                              className="px-2.5 py-1 rounded bg-emerald-600 text-white shrink-0"
                            >
                              {t.creator.resolveBtn}
                            </button>
                          ) : (
                            <span className="font-mono text-emerald-700">{t.creator.resolvedBadge}</span>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                    <Activity className="w-4 h-4 text-slate-500" />
                    <span>{t.creator.activityLogTitle}</span>
                  </h3>
                  <div className="divide-y divide-slate-100 text-xs max-h-80 overflow-y-auto">
                    {data.activityLogs.map((log) => (
                      <div key={log.id} className="py-2">
                        <p className="font-semibold text-slate-800">
                          {log.action} · {log.actorEmail}
                        </p>
                        <p className="text-slate-600">{log.details}</p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 8. DIAGNOSTICS & SAFE REPAIR */}
          {section === 'diagnostics' && (
            <div className="space-y-6">
              <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">
                    {t.creator.diagnosticsTitle}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {t.creator.diagnosticsDesc}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={diagBusy}
                    onClick={() => void handleRunDiagnosticsScan(true)}
                    className="min-h-[38px] px-3.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 disabled:opacity-50"
                  >
                    {diagBusy ? t.creator.analyzingBtn : t.creator.liveScanBtn}
                  </button>
                  <button
                    type="button"
                    disabled={diagBusy}
                    onClick={() => void handleRunSafeRepairs()}
                    className="min-h-[38px] px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    {diagBusy ? t.creator.repairingBtn : t.creator.safeRepairBtn}
                  </button>
                </div>
              </div>

              {lastRepairSummary && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-900">
                  {lastRepairSummary}
                </div>
              )}

              {avatarStatus && (
                <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-900">
                          {t.creator.avatarStorageTitle}
                        </h3>
                        <span
                          className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded ${
                            avatarStatus.avatarBucket.readyForUpload
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-red-100 text-red-800'
                          }`}
                        >
                          {avatarStatus.avatarBucket.readyForUpload
                            ? t.creator.avatarBucketReady
                            : t.creator.avatarBucketMissing}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">{t.creator.avatarStorageDesc}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={avatarMigrateBusy || !avatarStatus.avatarBucket.readyForUpload}
                        onClick={() => void handleMigrateAvatars(false)}
                        className="min-h-[34px] px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white disabled:opacity-50"
                      >
                        {avatarMigrateBusy ? t.creator.avatarMigratingBtn : t.creator.avatarMigrateBtn}
                      </button>
                      <button
                        type="button"
                        disabled={avatarMigrateBusy || !avatarStatus.avatarBucket.readyForUpload}
                        onClick={() => void handleMigrateAvatars(true)}
                        className="min-h-[34px] px-3 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 disabled:opacity-50"
                      >
                        {t.creator.avatarMigrateOAuthBtn}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs font-mono text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
                    <div>
                      <span className="text-slate-500">{t.creator.avatarBucketLabel} </span>
                      <span className="font-semibold text-slate-900">
                        {avatarStatus.avatarBucket.bucketName || avatarStatus.avatarBucket.configuredName}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500">{t.creator.avatarVideoBucketLabel} </span>
                      <span className="font-semibold text-slate-900">{avatarStatus.videoBucket}</span>
                    </div>
                    <div>
                      <span className="text-slate-500">{t.creator.avatarVisibilityLabel} </span>
                      <span className="font-semibold text-slate-900">
                        {avatarStatus.avatarBucket.isPrivate === false
                          ? t.creator.avatarVisibilityPublic
                          : t.creator.avatarVisibilityPrivate}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-3">
                    <div className="border border-slate-200 rounded-lg p-2.5">
                      <p className="text-[11px] text-slate-500">{t.creator.avatarSupabaseCountLabel}</p>
                      <p className="text-lg font-mono font-bold text-slate-900 tabular-nums">
                        {avatarStatus.summary.supabaseCount}
                      </p>
                    </div>
                    <div className="border border-slate-200 rounded-lg p-2.5">
                      <p className="text-[11px] text-slate-500">{t.creator.avatarRecoverableCountLabel}</p>
                      <p className="text-lg font-mono font-bold text-slate-900 tabular-nums">
                        {avatarStatus.summary.recoverableCount}
                      </p>
                    </div>
                    <div className="border border-slate-200 rounded-lg p-2.5">
                      <p className="text-[11px] text-slate-500">{t.creator.avatarOAuthCountLabel}</p>
                      <p className="text-lg font-mono font-bold text-slate-900 tabular-nums">
                        {avatarStatus.summary.externalOAuthCount}
                      </p>
                    </div>
                  </div>

                  {avatarStatus.avatarBucket.error && (
                    <p className="text-xs text-red-700">{avatarStatus.avatarBucket.error}</p>
                  )}
                  {avatarMigrateSummary && (
                    <p className="text-xs text-emerald-700 font-medium">{avatarMigrateSummary}</p>
                  )}
                </section>
              )}

              {diagReport && (
                <>
                  <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                    {[
                      { label: t.creator.queuePending, val: diagReport.queues.pending },
                      { label: t.creator.queueInProgress, val: diagReport.queues.inProgress },
                      { label: t.creator.queueCompleted, val: diagReport.queues.completed },
                      { label: t.creator.queueFailed, val: diagReport.queues.failed },
                      { label: t.creator.queueIntervention, val: diagReport.queues.requiresIntervention },
                    ].map((card) => (
                      <div key={card.label} className="bg-white border border-slate-200 rounded-xl p-3.5">
                        <p className="text-[11px] text-slate-500">{card.label}</p>
                        <p className="text-xl font-mono font-bold text-slate-900 tabular-nums mt-1">
                          {card.val}
                        </p>
                      </div>
                    ))}
                  </div>

                  {diagReport.storageMetrics && (
                    <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {t.creator.storageMetricsTitle}
                      </h3>
                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                        {[
                          {
                            label: t.creator.storageBytesFreed,
                            val: `${(diagReport.storageMetrics.totalBytesFreed / (1024 * 1024)).toFixed(2)} MB`,
                          },
                          {
                            label: t.creator.storagePending,
                            val: diagReport.storageMetrics.pendingCount,
                          },
                          {
                            label: t.creator.storageProcessing,
                            val: diagReport.storageMetrics.processingCount,
                          },
                          {
                            label: t.creator.storageVerifiedDeleted,
                            val: diagReport.storageMetrics.completedCount,
                          },
                          {
                            label: t.creator.storagePermanentFailed,
                            val: diagReport.storageMetrics.failedPermanentCount,
                          },
                          {
                            label: t.creator.storageProtectedSaved,
                            val: diagReport.storageMetrics.protectedSavedCount,
                          },
                        ].map((item) => (
                          <div key={item.label} className="border border-slate-200 rounded-lg p-2.5 bg-slate-50/50">
                            <p className="text-[11px] text-slate-500">{item.label}</p>
                            <p className="text-base font-mono font-bold text-slate-900 tabular-nums mt-0.5">
                              {item.val}
                            </p>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-sm font-semibold text-slate-900">{t.creator.integratedSubsystemsTitle}</h3>
                      <span className="text-[11px] font-mono text-slate-500">
                        {t.creator.overallStatusLabel} {diagReport.overallStatus.toUpperCase()} · {diagReport.env}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                      {diagReport.subsystems.map((sub) => (
                        <div
                          key={sub.id}
                          className="border border-slate-200 rounded-lg p-3 space-y-1 bg-slate-50/50"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-900">{sub.label}</span>
                            <span
                              className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded ${
                                sub.status === 'healthy'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : sub.status === 'degraded'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-red-100 text-red-800'
                              }`}
                            >
                              {sub.status}
                            </span>
                          </div>
                          <p className="text-xs text-slate-600">{sub.summary}</p>
                        </div>
                      ))}
                    </div>
                  </section>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {t.creator.inconsistenciesTitle} ({diagReport.issues.length})
                      </h3>
                      {diagReport.issues.length === 0 ? (
                        <p className="text-xs text-emerald-700">
                          {t.creator.noInconsistencies}
                        </p>
                      ) : (
                        <div className="divide-y divide-slate-100 max-h-80 overflow-y-auto text-xs">
                          {diagReport.issues.map((issue) => (
                            <div key={issue.id} className="py-2.5 space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-semibold text-slate-900">{issue.code}</span>
                                <span
                                  className={`font-mono text-[10px] px-2 py-0.5 rounded ${
                                    issue.requiresIntervention
                                      ? 'bg-red-100 text-red-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {issue.requiresIntervention ? t.creator.requiresInterventionBadge : t.creator.autoRepairableBadge}
                                </span>
                              </div>
                              <p className="text-slate-600">{issue.description}</p>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {t.creator.syncQueueTitle} ({diagReport.queues.items.length})
                      </h3>
                      {diagReport.queues.items.length === 0 ? (
                        <p className="text-xs text-slate-500">{t.creator.noQueueTasks}</p>
                      ) : (
                        <div className="divide-y divide-slate-100 max-h-80 overflow-y-auto text-xs">
                          {diagReport.queues.items.map((item) => (
                            <div key={item.id} className="py-2 space-y-0.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-slate-800 truncate">{item.target}</span>
                                <span className="font-semibold text-slate-700 shrink-0">
                                  {item.statusLabel} ({item.attempts}/{item.maxAttempts})
                                </span>
                              </div>
                              {item.lastError && (
                                <p className="text-red-700 text-[11px]">{item.lastError}</p>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                </>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Reschedule Reservation Modal */}
      {rescheduleTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
          onClick={() => setRescheduleTarget(null)}
        >
          <form
            onSubmit={handleConfirmRescheduleReservation}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white rounded-2xl border border-slate-200 p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <CalendarClock className="w-4 h-4 text-red-600" />
                <h3 className="text-sm font-semibold text-slate-900">{t.creator.rescheduleModalTitle}</h3>
              </div>
              <button
                type="button"
                onClick={() => setRescheduleTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500">
              {t.creator.currentSlotPrefix} {rescheduleTarget.currentCycleId} · {t.creator.slotShort} #{rescheduleTarget.currentSegment}
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-700">{t.creator.newDateLabel}</label>
                <input
                  type="date"
                  required
                  min={data?.clock.cycleId}
                  value={rescheduleTarget.targetCycleId}
                  onChange={(e) =>
                    setRescheduleTarget((prev) =>
                      prev ? { ...prev, targetCycleId: e.target.value } : null,
                    )
                  }
                  className="w-full min-h-[38px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-700">{t.creator.slotShort} (1–{TOTAL_DAILY_SEGMENTS})</label>
                <input
                  type="number"
                  required
                  min={1}
                  max={TOTAL_DAILY_SEGMENTS}
                  value={rescheduleTarget.targetSegment}
                  onChange={(e) =>
                    setRescheduleTarget((prev) =>
                      prev ? { ...prev, targetSegment: Number(e.target.value) } : null,
                    )
                  }
                  className="w-full min-h-[38px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRescheduleTarget(null)}
                className="px-3 py-2 rounded-lg border border-slate-200 text-xs font-medium text-slate-700"
              >
                {t.common.cancel}
              </button>
              <button
                type="submit"
                className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold"
              >
                {t.creator.saveChangeBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit / Assign Video Modal */}
      {editVideoTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
          onClick={() => setEditVideoTarget(null)}
        >
          <form
            onSubmit={handleSaveVideoEdit}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md bg-white rounded-2xl border border-slate-200 p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">{t.creator.editVideoModalTitle}</h3>
              <button
                type="button"
                onClick={() => setEditVideoTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-700">{t.creator.titleLabel}</label>
              <input
                type="text"
                required
                maxLength={140}
                value={editVideoTarget.title}
                onChange={(e) =>
                  setEditVideoTarget((prev) => (prev ? { ...prev, title: e.target.value } : null))
                }
                className="w-full min-h-[38px] rounded-lg border border-slate-300 px-3 text-xs"
              />
            </div>

            <div className="flex flex-col gap-2 text-xs">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  checked={editVideoTarget.mode === 'scheduled'}
                  onChange={() =>
                    setEditVideoTarget((prev) => (prev ? { ...prev, mode: 'scheduled' } : null))
                  }
                />
                <span>{t.creator.scheduleRescheduleOpt}</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="radio"
                  checked={editVideoTarget.mode === 'saved'}
                  onChange={() =>
                    setEditVideoTarget((prev) => (prev ? { ...prev, mode: 'saved' } : null))
                  }
                />
                <span>{t.creator.keepInLibraryOpt}</span>
              </label>
            </div>

            {editVideoTarget.mode === 'scheduled' && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-xs font-medium text-slate-700">{t.creator.dateLabel}</label>
                  <input
                    type="date"
                    required
                    min={data?.clock.cycleId}
                    value={editVideoTarget.cycleId}
                    onChange={(e) =>
                      setEditVideoTarget((prev) => (prev ? { ...prev, cycleId: e.target.value } : null))
                    }
                    className="w-full min-h-[38px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-slate-700">{t.creator.slotShort} (1–{TOTAL_DAILY_SEGMENTS})</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={TOTAL_DAILY_SEGMENTS}
                    value={editVideoTarget.segmentNumber}
                    onChange={(e) =>
                      setEditVideoTarget((prev) =>
                        prev ? { ...prev, segmentNumber: Number(e.target.value) } : null,
                      )
                    }
                    className="w-full min-h-[38px] rounded-lg border border-slate-300 px-2.5 text-xs font-mono"
                  />
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditVideoTarget(null)}
                className="px-3 py-2 rounded-lg border border-slate-200 text-xs font-medium text-slate-700"
              >
                {t.common.cancel}
              </button>
              <button
                type="submit"
                className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold"
              >
                {t.creator.saveChangesBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Protected Preview Modal */}
      {previewMedia && (
        <div
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
          onClick={() => setPreviewMedia(null)}
        >
          <div
            className="w-full max-w-sm bg-zinc-950 border border-zinc-800 rounded-2xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-3.5 border-b border-zinc-800 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">{previewMedia.title}</p>
                <p className="text-[11px] text-zinc-400 truncate">{previewMedia.subtitle}</p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewMedia(null)}
                className="min-h-[32px] px-2.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-white"
              >
                {t.common.close}
              </button>
            </div>
            <div className="relative bg-black aspect-[9/16] max-h-[72dvh] flex items-center justify-center">
              <video
                key={`${previewMedia.url}_${previewRetryNonce}`}
                src={
                  previewRetryNonce > 0
                    ? `${previewMedia.url}${previewMedia.url.includes('?') ? '&' : '?'}r=${previewRetryNonce}`
                    : previewMedia.url
                }
                controls
                autoPlay
                playsInline
                controlsList="nodownload noplaybackrate"
                disablePictureInPicture
                disableRemotePlayback
                onContextMenu={(e) => e.preventDefault()}
                onCanPlay={() => setPreviewError(false)}
                onError={() => setPreviewError(true)}
                className="w-full h-full object-contain select-none"
              />
              {previewError && (
                <div className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-6 text-center space-y-3">
                  <AlertOctagon className="w-6 h-6 text-amber-400" />
                  <p className="text-xs text-zinc-300">{t.broadcast.videoLoadInterrupted}</p>
                  <button
                    type="button"
                    onClick={() => {
                      setPreviewError(false);
                      setPreviewRetryNonce((n) => n + 1);
                    }}
                    className="min-h-[40px] px-4 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{t.broadcast.retrySignal}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
