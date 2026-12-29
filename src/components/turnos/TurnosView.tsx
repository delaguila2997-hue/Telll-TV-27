import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  CalendarClock,
  CheckCircle2,
  Clock,
  Film,
  Info,
  Lock,
  Play,
  Upload,
  X,
} from 'lucide-react';
import {
  ackUploadQueueNotification,
  apiRequest,
  fetchUploadQueueStatus,
  setUploadQueueNotificationPreference,
} from '../../lib/api';
import {
  enableAndRegisterFcmPush,
  refreshFcmTokenIfEnabled,
  unregisterFcmPush,
  type FcmPushRegistrationStatus,
} from '../../lib/pushNotifications';
import { resolveApiUrl } from '../../lib/runtimeConfig';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import {
  translateReservationStatus,
  translateVideoStatusLabel,
} from '../../shared/i18n';
import {
  TOTAL_DAILY_SEGMENTS,
  type BroadcastClockState,
} from '../../shared/schedule';
import type {
  ReservationItem,
  UploadQueueReservationItem,
  UploadQueueSnapshot,
  UploadQueueStatusCode,
  VideoItem,
} from '../../types/telltv';
import { getSeedVideo, listActiveSeedVideoIds } from '../../lib/p2p/p2pSeedStore';
import { useSuppressAdBanner } from '../../lib/ads/admobService';
import { VideoUploadModal } from './VideoUploadModal';

interface AvailableSlotItem {
  cycleId: string;
  slotDateGt?: string;
  blockNumber: number;
  segmentNumber: number;
  slotInBlock: 1 | 2;
  segmentType: 'free' | 'paid';
  durationSeconds: number;
  startEpochMs: number;
  endEpochMs: number;
  startTimeGt?: string;
  endTimeGt?: string;
  startTimeGtLabel?: string;
  endTimeGtLabel?: string;
  isLiveNow?: boolean;
}

interface TodayScheduleResponse {
  cycleId: string;
  periodLabel: string;
  serverTimeMs: number;
  clock: BroadcastClockState;
  totalBlocks: number;
  totalSegments: number;
  hasMyReservationToday: boolean;
  cycleSummary: {
    totalSegments: number;
    totalAvailable: number;
    firstAvailableSegment: number | null;
    ranges: Array<{
      start: number;
      end: number;
      availableCount: number;
    }>;
  };
  availableSlots: AvailableSlotItem[];
}

interface TurnosViewProps {
  onRequireLogin: () => void;
  uploadTargetReservationId?: string | null;
  onConsumeUploadTarget?: () => void;
}

const SLOT_RANGE_BOUNDS = [
  { start: 1, end: 200 },
  { start: 201, end: 400 },
  { start: 401, end: 600 },
  { start: 601, end: 800 },
  { start: 801, end: 1000 },
  { start: 1001, end: 1200 },
  { start: 1201, end: TOTAL_DAILY_SEGMENTS },
];

const NOTIFIED_GRANTS_STORAGE_KEY = 'telltv_notified_grants_v1';

function readDispatchedGrantIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(NOTIFIED_GRANTS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((v): v is string => typeof v === 'string');
      return new Set(ids);
    }
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown[] }).entries)) {
      const valid = (parsed as { entries: Array<{ id?: string; ts?: number }> }).entries.filter(
        (e) => typeof e?.id === 'string' && typeof e?.ts === 'number' && e.ts > cutoff,
      );
      if (valid.length === 0) {
        window.localStorage.removeItem(NOTIFIED_GRANTS_STORAGE_KEY);
      }
      return new Set(valid.map((e) => e.id as string));
    }
    return new Set();
  } catch {
    return new Set();
  }
}

function saveDispatchedGrantId(reservationId: string) {
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const raw = window.localStorage.getItem(NOTIFIED_GRANTS_STORAGE_KEY);
    let entries: Array<{ id: string; ts: number }> = [];
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown[] }).entries)) {
        entries = (parsed as { entries: Array<{ id?: string; ts?: number }> }).entries
          .filter((e): e is { id: string; ts: number } => typeof e?.id === 'string' && typeof e?.ts === 'number' && e.ts > cutoff);
      }
    }
    if (!entries.some((e) => e.id === reservationId)) {
      entries.push({ id: reservationId, ts: Date.now() });
    }
    window.localStorage.setItem(
      NOTIFIED_GRANTS_STORAGE_KEY,
      JSON.stringify({ entries: entries.slice(-30) }),
    );
  } catch {
    // Ignore localStorage quota failure
  }
}

async function ensureTellTvServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration('/telltv-sw.js');
    if (existing) return existing;
    return await navigator.serviceWorker.register('/telltv-sw.js');
  } catch {
    return null;
  }
}

async function showTurnReadySystemNotification(params: {
  reservationId: string;
  title: string;
  body: string;
}) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  const reg = await ensureTellTvServiceWorker();
  const tag = `telltv_turn_${params.reservationId}`;
  if (reg?.active) {
    reg.active.postMessage({
      type: 'TELLTV_SHOW_NOTIFICATION',
      title: params.title,
      body: params.body,
      tag,
      reservationId: params.reservationId,
      url: `/?tab=turnos&upload=${encodeURIComponent(params.reservationId)}`,
    });
    return;
  }

  try {
    new Notification(params.title, {
      body: params.body,
      tag,
    });
  } catch {
    // Some mobile browsers require ServiceWorkerRegistration.showNotification
    if (reg && typeof reg.showNotification === 'function') {
      await reg.showNotification(params.title, {
        body: params.body,
        tag,
        data: { url: '/', reservationId: params.reservationId },
      }).catch(() => {});
    }
  }
}

export function TurnosView({
  onRequireLogin,
  uploadTargetReservationId,
  onConsumeUploadTarget,
}: TurnosViewProps) {
  const { firebaseUser, publicProfile, isAdmin } = useAuth();
  const { lang, t } = useLanguage();
  const [clock, setClock] = useState<BroadcastClockState | null>(null);
  const [todayData, setTodayData] = useState<TodayScheduleResponse | null>(null);
  const [rangeIndex, setRangeIndex] = useState<number>(-1);
  const [myReservations, setMyReservations] = useState<ReservationItem[]>([]);
  const [myVideos, setMyVideos] = useState<VideoItem[]>([]);
  const [uploadQueue, setUploadQueue] = useState<UploadQueueSnapshot | null>(null);
  const [notifUpdating, setNotifUpdating] = useState(false);
  const [pushStatus, setPushStatus] = useState<FcmPushRegistrationStatus | null>(null);
  const [browserNotifPermission, setBrowserNotifPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported',
  );
  const [loading, setLoading] = useState(true);
  const [reservingSlot, setReservingSlot] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [uploadTarget, setUploadTarget] = useState<ReservationItem | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoItem | null>(null);
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string | null>(null);
  const [localSeedIds, setLocalSeedIds] = useState<Set<string>>(() => new Set());
  const [previewError, setPreviewError] = useState(false);

  const prevStatusByResvRef = useRef<Map<string, UploadQueueStatusCode>>(new Map());
  const swRegisteredRef = useRef(false);

  useSuppressAdBanner('turnos-upload-modal', Boolean(uploadTarget));
  useSuppressAdBanner('turnos-preview-modal', Boolean(previewVideo));

  useEffect(() => {
    setPreviewError(false);
    if (!previewVideo?.videoId) {
      setPreviewBlobUrl(null);
      return;
    }
    let active = true;
    let objectUrl: string | null = null;
    void getSeedVideo(previewVideo.videoId).then((seed) => {
      if (!active) return;
      if (!seed || seed.chunks.length === 0) {
        setPreviewBlobUrl(null);
        setPreviewError(true);
        return;
      }
      objectUrl = URL.createObjectURL(new Blob(seed.chunks, { type: seed.mimeType || 'video/mp4' }));
      setPreviewBlobUrl(objectUrl);
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [previewVideo?.videoId]);

  const dispatchUnreadTurnNotifications = useCallback(
    async (snapshot: UploadQueueSnapshot) => {
      if (!snapshot || !snapshot.notificationsEnabled) return;
      if (typeof window === 'undefined' || !('Notification' in window)) return;
      if (Notification.permission !== 'granted') return;

      const dispatched = readDispatchedGrantIds();
      for (const item of snapshot.unreadNotifications || []) {
        if (!item?.reservationId || dispatched.has(item.reservationId)) continue;
        saveDispatchedGrantId(item.reservationId);
        await showTurnReadySystemNotification({
          reservationId: item.reservationId,
          title: item.title || t.turnos.turnReadyTitle,
          body: item.body || t.turnos.turnReadyBody,
        });
      }
    },
    [t.turnos.turnReadyBody, t.turnos.turnReadyTitle],
  );

  const applyQueueSnapshot = useCallback(
    (snapshot: UploadQueueSnapshot) => {
      const nextMap = new Map<string, UploadQueueStatusCode>();
      for (const item of snapshot.reservations || []) {
        nextMap.set(item.reservationId, item.status);
      }

      // Detect live WAITING -> AVAILABLE transition so the user gets notified immediately
      for (const item of snapshot.reservations || []) {
        const prev = prevStatusByResvRef.current.get(item.reservationId);
        if (prev === 'WAITING' && item.status === 'AVAILABLE') {
          setFeedback({
            type: 'ok',
            text: `${t.turnos.turnReadyTitle} (#${String(item.segmentNumber).padStart(3, '0')})`,
          });
        }
      }
      prevStatusByResvRef.current = nextMap;
      setUploadQueue(snapshot);
      void dispatchUnreadTurnNotifications(snapshot);
    },
    [dispatchUnreadTurnNotifications, t.turnos.turnReadyTitle],
  );

  const slotRanges = useMemo(
    () =>
      SLOT_RANGE_BOUNDS.map((b) => ({
        ...b,
        label: `${t.turnos.rangePrefix} ${b.start}–${b.end}`,
      })),
    [t.turnos.rangePrefix],
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const todayRes = await apiRequest<TodayScheduleResponse>('/api/schedule/today');
      setClock(todayRes.clock);
      setTodayData(todayRes);

      if (firebaseUser) {
        const myRes = await apiRequest<{
          reservations: ReservationItem[];
          videos: VideoItem[];
          uploadQueue?: UploadQueueSnapshot;
        }>('/api/reservations/my', { requireAuth: true });
        setMyReservations(Array.isArray(myRes.reservations) ? myRes.reservations : []);
        setMyVideos(Array.isArray(myRes.videos) ? myRes.videos : []);
        void listActiveSeedVideoIds().then((ids) => setLocalSeedIds(new Set(ids))).catch(() => {});
        if (myRes.uploadQueue) {
          applyQueueSnapshot(myRes.uploadQueue);
        }
      } else {
        setMyReservations([]);
        setMyVideos([]);
        setUploadQueue(null);
        prevStatusByResvRef.current = new Map();
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : t.turnos.loadErrorFallback,
      });
    } finally {
      setLoading(false);
    }
  }, [applyQueueSnapshot, firebaseUser, t.turnos.loadErrorFallback]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Register SW & refresh FCM device token silently when user has notifications enabled
  useEffect(() => {
    if (!firebaseUser || !uploadQueue?.notificationsEnabled || swRegisteredRef.current) return;
    swRegisteredRef.current = true;
    void ensureTellTvServiceWorker();
    void refreshFcmTokenIfEnabled().then((res) => {
      if (res) {
        setPushStatus(res.status);
        if (typeof window !== 'undefined' && 'Notification' in window) {
          setBrowserNotifPermission(Notification.permission);
        }
      }
    });
  }, [firebaseUser, uploadQueue?.notificationsEnabled]);

  // Listen to SW notification clicks & foreground FCM messages
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'TELLTV_NOTIFICATION_CLICKED') {
        void loadData();
      }
    };
    const onForegroundPush = () => {
      void loadData();
    };
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', onSwMessage);
    }
    window.addEventListener('telltv:push-received', onForegroundPush);
    return () => {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', onSwMessage);
      }
      window.removeEventListener('telltv:push-received', onForegroundPush);
    };
  }, [loadData]);

  // Live SSE updates for queue position & unlock events
  useEffect(() => {
    if (!firebaseUser || typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    let active = true;
    let source: EventSource | null = null;
    let refreshTimer: number | null = null;
    let inFlight = false;
    let pendingRefresh = false;

    const scheduleQueueRefresh = () => {
      if (!active) return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      if (refreshTimer !== null) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (!active) return;
        inFlight = true;
        void fetchUploadQueueStatus(lang)
          .then((snap) => {
            if (active) applyQueueSnapshot(snap);
          })
          .catch(() => {})
          .finally(() => {
            inFlight = false;
            if (active && pendingRefresh) {
              pendingRefresh = false;
              scheduleQueueRefresh();
            }
          });
      }, 250);
    };

    const connectSse = async () => {
      try {
        const token = await firebaseUser.getIdToken();
        if (!active) return;
        source = new EventSource(
          resolveApiUrl(
            `/api/upload-queue/stream?token=${encodeURIComponent(token)}&lang=${encodeURIComponent(lang)}`,
          ),
        );
        source.onmessage = (event) => {
          if (!active) return;
          try {
            const payload = JSON.parse(event.data) as {
              type?: string;
              reservationId?: string;
              segmentNumber?: number;
            } & Partial<UploadQueueSnapshot>;

            if (payload.type === 'snapshot' && Array.isArray(payload.reservations)) {
              applyQueueSnapshot(payload as UploadQueueSnapshot);
              return;
            }

            if (payload.type === 'queue_update' || payload.type === 'upload_authorized') {
              scheduleQueueRefresh();
            }
          } catch {
            // Ignore malformed SSE chunk
          }
        };
      } catch {
        // Polling fallback handles updates below
      }
    };

    void connectSse();
    return () => {
      active = false;
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      source?.close();
    };
  }, [applyQueueSnapshot, firebaseUser, lang]);

  const hasWaitingReservation = useMemo(
    () => Boolean(uploadQueue?.reservations?.some((item) => item.status === 'WAITING')),
    [uploadQueue?.reservations],
  );

  // Fallback poll while user has a waiting reservation so position updates smoothly even if SSE drops
  useEffect(() => {
    if (!firebaseUser || !hasWaitingReservation) return;
    const timer = window.setInterval(() => {
      void fetchUploadQueueStatus(lang)
        .then((snap) => applyQueueSnapshot(snap))
        .catch(() => {});
    }, 8000);
    return () => window.clearInterval(timer);
  }, [applyQueueSnapshot, firebaseUser, hasWaitingReservation, lang]);

  const activeCycleId = todayData?.cycleId || clock?.cycleId || '';
  const availableSlots = useMemo(() => todayData?.availableSlots || [], [todayData]);

  const myVideoById = useMemo(() => {
    const map = new Map<string, VideoItem>();
    for (const v of myVideos) {
      map.set(v.videoId, v);
    }
    return map;
  }, [myVideos]);

  const queueByReservationId = useMemo(() => {
    const map = new Map<string, UploadQueueReservationItem>();
    for (const item of uploadQueue?.reservations || []) {
      map.set(item.reservationId, item);
    }
    return map;
  }, [uploadQueue?.reservations]);

  const myActiveReservationsToday = useMemo(() => {
    if (!activeCycleId) return [];
    return myReservations.filter(
      (r) =>
        r.cycleId === activeCycleId &&
        r.status !== 'cancelled' &&
        r.status !== 'rejected' &&
        r.status !== 'expired',
    );
  }, [activeCycleId, myReservations]);

  const hasNormalUserTodayLimit = useMemo(() => {
    if (isAdmin) return false;
    return Boolean(todayData?.hasMyReservationToday || myActiveReservationsToday.length > 0);
  }, [isAdmin, myActiveReservationsToday.length, todayData?.hasMyReservationToday]);

  const visibleSlots = useMemo(() => {
    const now = clock ? clock.serverTimeMs : Date.now();
    const activeRange = rangeIndex >= 0 ? slotRanges[rangeIndex] : null;
    return availableSlots.filter((s) => {
      if (s.endEpochMs <= now) return false;
      if (activeRange && (s.segmentNumber < activeRange.start || s.segmentNumber > activeRange.end)) {
        return false;
      }
      return true;
    });
  }, [availableSlots, clock, rangeIndex, slotRanges]);

  const jumpToFirstAvailableRange = () => {
    const firstSeg = availableSlots[0]?.segmentNumber;
    if (!firstSeg) return;
    const idx = slotRanges.findIndex((r) => firstSeg >= r.start && firstSeg <= r.end);
    if (idx >= 0) setRangeIndex(idx);
  };

  const handleToggleNotifications = async () => {
    if (!firebaseUser) {
      onRequireLogin();
      return;
    }
    if (notifUpdating) return;
    setNotifUpdating(true);
    try {
      const nextEnabled = !(uploadQueue?.notificationsEnabled ?? false);
      if (nextEnabled) {
        await ensureTellTvServiceWorker();
        const pushRes = await enableAndRegisterFcmPush();
        setPushStatus(pushRes.status);
        if (typeof window !== 'undefined' && 'Notification' in window) {
          setBrowserNotifPermission(Notification.permission);
        }
        swRegisteredRef.current = true;
      } else {
        await unregisterFcmPush().catch(() => {});
        setPushStatus(null);
      }
      const prefRes = await setUploadQueueNotificationPreference(nextEnabled);
      setUploadQueue((prev) =>
        prev
          ? { ...prev, notificationsEnabled: prefRes.notificationsEnabled }
          : prev,
      );
      if (!nextEnabled && (uploadQueue?.unreadNotificationsCount ?? 0) > 0) {
        await ackUploadQueueNotification().catch(() => {});
      }
      const refreshed = await fetchUploadQueueStatus(lang).catch(() => null);
      if (refreshed) applyQueueSnapshot(refreshed);
    } finally {
      setNotifUpdating(false);
    }
  };

  const handleDismissTurnReadyAlert = async (reservationId?: string) => {
    try {
      await ackUploadQueueNotification(reservationId);
      const refreshed = await fetchUploadQueueStatus(lang);
      applyQueueSnapshot(refreshed);
    } catch {
      // Ignore ack errors
    }
  };

  const handleOpenUploadModal = (reservation: ReservationItem) => {
    const queueItem = queueByReservationId.get(reservation.reservationId);
    if (queueItem?.status === 'WAITING') {
      setFeedback({
        type: 'err',
        text: `${t.turnos.waitingNote} (#${queueItem.queuePosition ?? 1})`,
      });
      return;
    }
    saveDispatchedGrantId(reservation.reservationId);
    void ackUploadQueueNotification(reservation.reservationId)
      .then(() =>
        setUploadQueue((prev) =>
          prev
            ? {
                ...prev,
                unreadNotificationsCount: (prev.unreadNotifications || []).filter(
                  (n) => n.reservationId !== reservation.reservationId,
                ).length,
                unreadNotifications: (prev.unreadNotifications || []).filter(
                  (n) => n.reservationId !== reservation.reservationId,
                ),
              }
            : prev,
        ),
      )
      .catch(() => {});
    setUploadTarget(reservation);
  };

  useEffect(() => {
    if (!uploadTargetReservationId || loading) return;
    const match = myReservations.find((r) => r.reservationId === uploadTargetReservationId);
    if (!match) {
      return;
    }
    const queueItem = queueByReservationId.get(match.reservationId);
    if (queueItem?.status === 'WAITING') {
      setFeedback({
        type: 'err',
        text: `${t.turnos.waitingNote} (#${queueItem.queuePosition ?? 1})`,
      });
    } else if (match.status === 'reserved_pending_video') {
      saveDispatchedGrantId(match.reservationId);
      void ackUploadQueueNotification(match.reservationId).catch(() => {});
      setUploadTarget(match);
    }
    onConsumeUploadTarget?.();
  }, [
    loading,
    myReservations,
    onConsumeUploadTarget,
    queueByReservationId,
    t.turnos.waitingNote,
    uploadTargetReservationId,
  ]);

  const handleReserveSlot = async (slot: AvailableSlotItem) => {
    setFeedback(null);
    if (!firebaseUser || !publicProfile) {
      onRequireLogin();
      return;
    }
    if (reservingSlot !== null) return;

    if (hasNormalUserTodayLimit) {
      setFeedback({
        type: 'err',
        text: `${t.turnos.limitAlreadyActiveErr} (${activeCycleId})`,
      });
      return;
    }

    setReservingSlot(slot.segmentNumber);
    try {
      const idempotencyKey =
        typeof crypto?.randomUUID === 'function'
          ? `${firebaseUser.uid}_${slot.cycleId}_${slot.segmentNumber}_${crypto.randomUUID()}`
          : `${firebaseUser.uid}_${slot.cycleId}_${slot.segmentNumber}_${Date.now()}`;

      const res = await apiRequest<{
        reservation?: ReservationItem;
        uploadQueue?: UploadQueueSnapshot;
      }>('/api/reservations/create', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({
          cycleId: slot.cycleId,
          segmentNumber: slot.segmentNumber,
          idempotencyKey,
        }),
      });

      const reservedItem = res?.reservation;
      const queueEntry = res?.uploadQueue?.reservations?.find(
        (item) => item.reservationId === reservedItem?.reservationId,
      );

      if (res?.uploadQueue) {
        applyQueueSnapshot(res.uploadQueue);
      }

      if (queueEntry?.status === 'WAITING') {
        setFeedback({
          type: 'ok',
          text: `${t.turnos.reservedWaitingToastPrefix}${String(slot.segmentNumber).padStart(3, '0')} ${t.turnos.reservedWaitingToastMiddle}${queueEntry.queuePosition ?? 1} ${t.turnos.reservedWaitingToastSuffix}`,
        });
      } else {
        setFeedback({
          type: 'ok',
          text: `${t.turnos.reserveSuccessPrefix}${String(slot.segmentNumber).padStart(3, '0')} ${t.turnos.reserveSuccessSuffix}`,
        });
        if (reservedItem) {
          saveDispatchedGrantId(reservedItem.reservationId);
          void ackUploadQueueNotification(reservedItem.reservationId).catch(() => {});
          setUploadTarget(reservedItem);
        }
      }
      await loadData();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : t.turnos.reserveErrorFallback,
      });
      await loadData();
    } finally {
      setReservingSlot(null);
    }
  };

  const handleCancelReservation = async (reservationId: string) => {
    setFeedback(null);
    try {
      await apiRequest('/api/reservations/cancel', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({ reservationId }),
      });
      setFeedback({
        type: 'ok',
        text: t.turnos.cancelSuccess,
      });
      await loadData();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : t.turnos.cancelErrorFallback,
      });
    }
  };

  const isTransition = clock?.phase === 'transition';

  const getQueueStatusLabel = (code: UploadQueueStatusCode): string => {
    switch (code) {
      case 'AVAILABLE':
        return t.turnos.queueStatusAvailable;
      case 'WAITING':
        return t.turnos.queueStatusWaiting;
      case 'UPLOADING':
        return t.turnos.queueStatusUploading;
      case 'UPLOADED':
        return t.turnos.queueStatusUploaded;
    }
  };

  const getQueueStatusBadgeStyle = (code: UploadQueueStatusCode): string => {
    switch (code) {
      case 'AVAILABLE':
        return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
      case 'WAITING':
        return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
      case 'UPLOADING':
        return 'border-sky-500/40 bg-sky-500/15 text-sky-300';
      case 'UPLOADED':
        return 'border-emerald-500/30 bg-emerald-950/50 text-emerald-300';
    }
  };

  const notificationsEnabled = Boolean(uploadQueue?.notificationsEnabled);
  const unreadNotifs = uploadQueue?.unreadNotifications || [];
  const unreadCount = uploadQueue?.unreadNotificationsCount ?? 0;

  return (
    <div className="max-w-3xl mx-auto px-4 py-5 pb-24 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-display font-bold text-white">{t.turnos.title}</h1>
          <p className="text-xs text-zinc-400">
            {TOTAL_DAILY_SEGMENTS} {t.turnos.subtitle} ({clock?.guatemalaTimeLabel || '—'})
          </p>
        </div>

        {firebaseUser && (
          <button
            type="button"
            disabled={notifUpdating}
            onClick={() => void handleToggleNotifications()}
            title={t.turnos.bellTitle}
            aria-label={t.turnos.bellTitle}
            className={`relative min-h-[40px] px-3 rounded-xl border text-xs font-semibold inline-flex items-center gap-2 transition-colors ${
              notificationsEnabled
                ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200 hover:bg-emerald-950/60'
                : 'border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800'
            }`}
          >
            {notificationsEnabled ? (
              <Bell className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <BellOff className="w-4 h-4 text-zinc-400 shrink-0" />
            )}
            <span>
              {notificationsEnabled ? t.turnos.bellEnabledBadge : t.turnos.bellEnableBtn}
            </span>
            {unreadCount > 0 && (
              <span className="ml-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-red-600 text-white text-[10px] font-bold inline-flex items-center justify-center">
                {unreadCount}
              </span>
            )}
          </button>
        )}
      </div>

      {/* Clear Explanation of 6-Slot Video Upload System + Optional Bell Hint */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/75 p-4 space-y-2.5 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-start gap-2.5">
            <Info className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-white">
                {t.turnos.uploadQueueBannerTitle}
              </h2>
              <p className="text-zinc-300 leading-relaxed">
                {t.turnos.uploadQueueBannerDesc}
              </p>
            </div>
          </div>
          {uploadQueue && (
            <span className="text-[11px] font-mono text-zinc-300 bg-zinc-950/80 border border-zinc-800 px-2.5 py-1 rounded-lg shrink-0">
              {t.turnos.activeUploadsLabel}{' '}
              {typeof uploadQueue.windowStart === 'number' &&
              typeof uploadQueue.windowEnd === 'number' &&
              uploadQueue.windowStart <= uploadQueue.windowEnd
                ? `#${String(uploadQueue.windowStart).padStart(3, '0')}–#${String(uploadQueue.windowEnd).padStart(3, '0')}`
                : '—'}
            </span>
          )}
        </div>
        <div className="grid sm:grid-cols-3 gap-2 pt-1 text-[11px] text-zinc-300">
          <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 px-3 py-2">
            {t.turnos.uploadQueueStep1}
          </div>
          <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 px-3 py-2">
            {t.turnos.uploadQueueStep2}
          </div>
          <div className="rounded-xl bg-zinc-950/70 border border-zinc-800/80 px-3 py-2">
            {t.turnos.uploadQueueStep3}
          </div>
        </div>
        {firebaseUser && (
          <p className="text-[11px] text-zinc-400">
            {notificationsEnabled && (pushStatus === 'denied' || browserNotifPermission === 'denied')
              ? t.turnos.bellPermissionDeniedHint
              : notificationsEnabled && pushStatus === 'missing_vapid'
                ? t.turnos.bellPushMissingVapidHint
                : notificationsEnabled && pushStatus === 'unsupported'
                  ? t.turnos.bellPushUnsupportedHint
                  : notificationsEnabled && pushStatus === 'error'
                    ? t.turnos.bellPushErrorHint
                    : notificationsEnabled && pushStatus === 'registered'
                      ? t.turnos.bellPushReadyHint
                      : t.turnos.bellOptionalHint}
          </p>
        )}
      </div>

      {/* Exact 40 MB upload policy notice */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-center text-xs text-zinc-200">
        {t.turnos.recommendationNotice}
      </div>

      {/* Turn-ready Notification Banner when user's waiting slot unlocks */}
      {unreadNotifs.length > 0 && (
        <div className="rounded-2xl border border-emerald-500/40 bg-emerald-950/35 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-emerald-300 font-semibold text-sm">
              <Bell className="w-4 h-4 shrink-0" />
              <span>{unreadNotifs[0].title || t.turnos.turnReadyTitle}</span>
            </div>
            <p className="text-xs text-emerald-100/85">
              {unreadNotifs[0].body || t.turnos.turnReadyBody} (
              {t.broadcast.slotLabel} #{String(unreadNotifs[0].segmentNumber).padStart(3, '0')})
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleDismissTurnReadyAlert(unreadNotifs[0].reservationId)}
            className="min-h-[34px] px-3 rounded-xl bg-emerald-600/30 hover:bg-emerald-600/50 text-emerald-100 text-xs font-semibold shrink-0"
          >
            {t.turnos.dismissAlertBtn}
          </button>
        </div>
      )}

      {/* Rules & Daily Cycle Status Notice */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 text-zinc-300">
          <Lock className="w-4 h-4 text-red-500 shrink-0" />
          <span>
            {isTransition
              ? t.turnos.transitionBanner
              : !firebaseUser
              ? t.turnos.guestBanner
              : hasNormalUserTodayLimit
              ? `${t.turnos.alreadyReservedBanner} ${activeCycleId}.`
              : `${t.turnos.activeCycleBanner} (${activeCycleId}): ${t.turnos.subtitle}`}
          </span>
        </div>
        {!firebaseUser && (
          <button
            type="button"
            onClick={onRequireLogin}
            className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white font-semibold shrink-0"
          >
            {t.common.signIn}
          </button>
        )}
      </div>

      {feedback && (
        <div
          className={`rounded-xl border p-3.5 text-sm ${
            feedback.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
              : 'border-red-500/40 bg-red-950/30 text-red-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* User's Own Active Reservations for Today (Strictly Private) */}
      {myActiveReservationsToday.length > 0 && (
        <div
          data-tour="turnos-my-reservations"
          className="rounded-2xl border border-zinc-700 bg-zinc-900/80 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
              {t.turnos.myReservationTitle} ({activeCycleId})
            </h2>
            <span className="text-[11px] font-mono text-zinc-400">{t.turnos.privateOnlyYou}</span>
          </div>
          <div className="divide-y divide-zinc-800">
            {myActiveReservationsToday.map((r) => {
              const linkedVideo = r.videoId ? myVideoById.get(r.videoId) : undefined;
              const isPendingUpload = r.status === 'reserved_pending_video';
              const isBroadcasted = r.status === 'broadcasted';
              const queueInfo = queueByReservationId.get(r.reservationId);
              const queueStatus: UploadQueueStatusCode = queueInfo
                ? queueInfo.status
                : isPendingUpload
                ? 'AVAILABLE'
                : 'UPLOADED';
              const isWaitingInQueue = isPendingUpload && queueStatus === 'WAITING';
              const statusLabel = isPendingUpload
                ? translateReservationStatus('reserved_pending_video', lang)
                : linkedVideo
                ? translateVideoStatusLabel(linkedVideo.status, linkedVideo.displayStatusLabel, lang)
                : translateReservationStatus(r.status, lang);

              return (
                <div
                  key={r.reservationId}
                  className="py-3 flex flex-col gap-2.5"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-mono font-semibold text-white">
                          {t.broadcast.slotLabel} #{String(r.segmentNumber).padStart(3, '0')} · {t.common.minutes3}
                        </p>
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-bold tracking-wide ${getQueueStatusBadgeStyle(queueStatus)}`}
                        >
                          {queueStatus === 'WAITING' && <Clock className="w-3 h-3" />}
                          {queueInfo?.label || getQueueStatusLabel(queueStatus)}
                        </span>
                      </div>
                      <p className="text-xs text-zinc-400 truncate">
                        {t.turnos.statusLabel}{' '}
                        <span className={isPendingUpload ? 'text-amber-400 font-semibold' : 'text-emerald-400 font-semibold'}>
                          {statusLabel}
                        </span>
                        {linkedVideo ? ` · ${linkedVideo.title}` : ''}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {isPendingUpload && !isWaitingInQueue && (
                        <button
                          type="button"
                          data-tour="turnos-upload-btn"
                          onClick={() => handleOpenUploadModal(r)}
                          className="min-h-[38px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 bg-red-600 hover:bg-red-500 text-white"
                        >
                          <Upload className="w-3.5 h-3.5" />
                          <span>{t.turnos.uploadVideoBtn}</span>
                        </button>
                      )}
                      {isPendingUpload && isWaitingInQueue && (
                        <span className="min-h-[38px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 bg-zinc-800 text-zinc-400 border border-zinc-700 cursor-not-allowed">
                          <Lock className="w-3.5 h-3.5" />
                          <span>{t.turnos.waitingBtnDisabled}</span>
                        </span>
                      )}

                      {linkedVideo && localSeedIds.has(linkedVideo.videoId) && (
                        <button
                          type="button"
                          onClick={() => setPreviewVideo(linkedVideo)}
                          className="min-h-[38px] px-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold inline-flex items-center gap-1.5"
                        >
                          <Play className="w-3.5 h-3.5" />
                          <span>{t.turnos.previewBtn}</span>
                        </button>
                      )}

                      {!isBroadcasted && (
                        <button
                          type="button"
                          onClick={() => void handleCancelReservation(r.reservationId)}
                          className="min-h-[38px] px-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-xs"
                        >
                          {t.common.cancel}
                        </button>
                      )}

                      {isBroadcasted && (
                        <span className="text-xs text-emerald-400 inline-flex items-center gap-1">
                          <CheckCircle2 className="w-4 h-4" /> {t.turnos.broadcastedBadge}
                        </span>
                      )}
                    </div>
                  </div>

                  {isWaitingInQueue && queueInfo && (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-950/25 px-3 py-2 text-xs text-amber-200 space-y-1">
                      <p className="font-mono font-semibold">
                        {t.turnos.queuePositionLabel} #{queueInfo.queuePosition ?? 1} ·{' '}
                        {t.turnos.activeUploadsLabel}{' '}
                        {typeof uploadQueue?.windowStart === 'number' &&
                        typeof uploadQueue?.windowEnd === 'number' &&
                        uploadQueue.windowStart <= uploadQueue.windowEnd
                          ? `#${String(uploadQueue.windowStart).padStart(3, '0')}–#${String(uploadQueue.windowEnd).padStart(3, '0')}`
                          : '—'}
                      </p>
                      <p className="text-[11px] text-amber-200/85">
                        {t.turnos.waitingNote}
                      </p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Available Slots Controls (Today's Active Cycle Only — Reservation Rules Unchanged) */}
      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-zinc-300 font-mono">
            <CalendarClock className="w-4 h-4 text-red-500 shrink-0" />
            <span>
              {t.turnos.todaysCycle} <strong className="text-white">{activeCycleId || '—'}</strong> ·{' '}
              <span className="text-emerald-400">
                {availableSlots.length} {t.turnos.availableCountLabel}
              </span>
            </span>
          </div>

          {availableSlots.length > 0 && rangeIndex !== -1 && (
            <button
              type="button"
              onClick={jumpToFirstAvailableRange}
              className="min-h-[34px] px-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
            >
              {t.turnos.firstAvailableBtn} (#{String(availableSlots[0].segmentNumber).padStart(3, '0')})
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => setRangeIndex(-1)}
            className={`min-h-[36px] px-3 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 border ${
              rangeIndex === -1
                ? 'bg-white text-zinc-950 border-white'
                : 'bg-zinc-950 text-zinc-400 border-zinc-800 hover:text-white'
            }`}
          >
            {t.turnos.allAvailableTab} ({availableSlots.length})
          </button>
          {slotRanges.map((r, i) => {
            const count = todayData?.cycleSummary?.ranges?.[i]?.availableCount ?? 0;
            return (
              <button
                key={r.start}
                type="button"
                onClick={() => setRangeIndex(i)}
                className={`min-h-[36px] px-3 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 border ${
                  rangeIndex === i
                    ? 'bg-white text-zinc-950 border-white'
                    : 'bg-zinc-950 text-zinc-400 border-zinc-800 hover:text-white'
                }`}
              >
                {r.label} ({count})
              </button>
            );
          })}
        </div>
      </div>

      {/* Available Slots List (Only Unreserved Future Slots of Today) */}
      {loading ? (
        <div className="space-y-2.5">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-20 rounded-2xl bg-zinc-900/50 border border-zinc-800 animate-pulse" />
          ))}
        </div>
      ) : isTransition ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-8 text-center text-sm text-zinc-300 space-y-2">
          <p className="font-display font-semibold text-white">{t.turnos.transitionEmptyTitle}</p>
          <p className="text-xs text-zinc-400">{t.turnos.transitionEmptyDesc}</p>
        </div>
      ) : visibleSlots.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-8 text-center text-sm text-zinc-400 space-y-3">
          <p>
            {t.turnos.noSlotsInRange}{' '}
            {rangeIndex === -1 ? t.turnos.remainingCycleSuffix : slotRanges[rangeIndex]?.label}.
          </p>
          {rangeIndex !== -1 && availableSlots.length > 0 && (
            <button
              type="button"
              onClick={() => setRangeIndex(-1)}
              className="min-h-[40px] px-4 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-semibold"
            >
              {t.turnos.viewAllAvailableBtn} ({availableSlots.length})
            </button>
          )}
        </div>
      ) : (
        <div
          data-tour="turnos-slots-list"
          className="divide-y divide-zinc-800/80 rounded-2xl border border-zinc-800 bg-zinc-900/50 overflow-hidden"
        >
          {visibleSlots.map((slot, slotIdx) => {
            const startLabel = (slot.startTimeGtLabel || slot.startTimeGt || '12:03').slice(0, 5);
            const endLabel = (slot.endTimeGtLabel || slot.endTimeGt || '12:04').slice(0, 5);
            const blockedByDailyLimit = Boolean(firebaseUser && hasNormalUserTodayLimit);

            return (
              <div
                key={slot.segmentNumber}
                className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-zinc-900/80 transition-colors"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 text-sm font-semibold text-white">
                    <span className="font-mono tabular-nums">
                      {t.broadcast.slotLabel} #{String(slot.segmentNumber).padStart(3, '0')}
                    </span>
                    <span className="text-zinc-500" aria-hidden="true">·</span>
                    <span>{t.common.minutes3}</span>
                    {slot.isLiveNow && (
                      <span className="text-[11px] font-mono text-red-400">· {t.turnos.liveNowBadge}</span>
                    )}
                  </div>
                  <p className="text-xs text-zinc-400 font-mono tabular-nums">
                    {slot.slotDateGt || slot.cycleId} · {startLabel} – {endLabel} ·{' '}
                    <span className={blockedByDailyLimit ? 'text-amber-400' : 'text-emerald-400'}>
                      {blockedByDailyLimit ? t.turnos.dailyLimitReached : t.turnos.availableStatus}
                    </span>
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    data-tour={slotIdx === 0 ? 'turnos-reserve-btn' : undefined}
                    disabled={reservingSlot === slot.segmentNumber || blockedByDailyLimit}
                    onClick={() => void handleReserveSlot(slot)}
                    className={`min-h-[42px] px-4 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap ${
                      blockedByDailyLimit
                        ? 'bg-zinc-800 text-zinc-500 cursor-not-allowed'
                        : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                    }`}
                  >
                    {reservingSlot === slot.segmentNumber
                      ? t.turnos.reservingBtn
                      : !firebaseUser
                      ? t.turnos.reserveBtn
                      : blockedByDailyLimit
                      ? t.turnos.dailyLimitBtn
                      : t.turnos.reserveBtn}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {uploadTarget && (
        <VideoUploadModal
          reservation={uploadTarget}
          initialQueueItem={queueByReservationId.get(uploadTarget.reservationId) ?? null}
          onClose={() => setUploadTarget(null)}
          onCompleted={() => {
            setUploadTarget(null);
            void loadData();
          }}
        />
      )}

      {previewVideo && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4"
          onClick={() => setPreviewVideo(null)}
        >
          <div
            className="w-full max-w-sm bg-zinc-950 border border-zinc-800 rounded-3xl overflow-hidden shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-3.5 border-b border-zinc-800 flex items-center justify-between gap-3">
              <div className="min-w-0 flex items-center gap-2">
                <Film className="w-4 h-4 text-red-500 shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white truncate">{previewVideo.title}</p>
                  <p className="text-[11px] text-zinc-400 truncate">
                    {t.broadcast.slotLabel} #{String(previewVideo.segmentNumber).padStart(3, '0')} · {previewVideo.cycleId}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreviewVideo(null)}
                aria-label={t.turnos.closePreviewAria}
                className="min-h-[34px] min-w-[34px] rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="relative bg-black aspect-[9/16] max-h-[72dvh] flex items-center justify-center">
              {previewBlobUrl && (
                <video
                  key={previewVideo.videoId}
                  src={previewBlobUrl}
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
              )}
              {previewError && (
                <div className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-6 text-center space-y-3">
                  <AlertTriangle className="w-6 h-6 text-amber-400" />
                  <p className="text-xs text-zinc-300">{t.broadcast.videoLoadInterrupted}</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

