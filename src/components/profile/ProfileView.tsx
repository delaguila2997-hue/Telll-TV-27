import { useCallback, useEffect, useState, type ChangeEvent } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { AlertTriangle, ArrowLeft, Camera, Check, Edit3, Film, Play, Settings, X } from 'lucide-react';
import { auth, db } from '../../lib/firebase';
import { apiRequest, uploadWithProgress } from '../../lib/api';
import {
  isFirestoreNetworkError,
  isFirestorePermissionError,
  OperationType,
  reportFirestoreDiagnostic,
} from '../../lib/firestoreErrors';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { translateVideoStatusLabel } from '../../shared/i18n';
import { getSeedVideo, listActiveSeedVideoIds } from '../../lib/p2p/p2pSeedStore';
import { useSuppressAdBanner } from '../../lib/ads/admobService';
import type { PublicUserProfile, VideoItem } from '../../types/telltv';
import { SettingsModal } from './SettingsModal';

interface ProfileViewProps {
  targetUid: string | null; // null = current signed-in user
  onBackFromVisitor?: () => void;
  onRequireLogin: () => void;
}

export function ProfileView({ targetUid, onBackFromVisitor, onRequireLogin }: ProfileViewProps) {
  const {
    authReady,
    firebaseUser,
    publicProfile,
    firestoreNotice,
    refreshProfile,
    updateBioExplicit,
    updatePhotoExplicit,
  } = useAuth();
  const { lang, t } = useLanguage();
  const viewingUid = targetUid || firebaseUser?.uid || '';
  const isOwnProfile = Boolean(firebaseUser && viewingUid === firebaseUser.uid);

  const [profile, setProfile] = useState<PublicUserProfile | null>(null);
  const [videos, setVideos] = useState<VideoItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editingBio, setEditingBio] = useState(false);
  const [bioDraft, setBioDraft] = useState('');
  const [savingBio, setSavingBio] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [previewVideo, setPreviewVideo] = useState<VideoItem | null>(null);
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string | null>(null);
  const [localSeedIds, setLocalSeedIds] = useState<Set<string>>(() => new Set());
  const [previewError, setPreviewError] = useState(false);
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useSuppressAdBanner('profile-settings-modal', settingsOpen);
  useSuppressAdBanner('profile-preview-modal', Boolean(previewVideo));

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

  useEffect(() => {
    if (!isOwnProfile) return;
    void listActiveSeedVideoIds().then((ids) => setLocalSeedIds(new Set(ids))).catch(() => {});
  }, [isOwnProfile, videos.length]);

  const loadProfileData = useCallback(async () => {
    if (!authReady) {
      setLoading(true);
      return;
    }
    if (!viewingUid) {
      setProfile(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      let loadedProfile: PublicUserProfile | null = null;
      if (isOwnProfile && publicProfile) {
        loadedProfile = publicProfile;
      } else {
        let firestoreErr: unknown = null;
        try {
          const snap = await getDoc(doc(db, 'users', viewingUid));
          if (snap.exists()) {
            loadedProfile = snap.data() as PublicUserProfile;
          }
        } catch (err) {
          firestoreErr = err;
          reportFirestoreDiagnostic(err, OperationType.GET, `users/${viewingUid}`);
        }

        // Enrich or fallback via authoritative backend /api/profile/public/:uid so saved bio/photoUrl are always visible
        try {
          const publicRes = await apiRequest<{
            ok?: boolean;
            profile?: PublicUserProfile | null;
          }>(`/api/profile/public/${encodeURIComponent(viewingUid)}`);
          if (publicRes?.profile) {
            const srv = publicRes.profile;
            if (!loadedProfile) {
              loadedProfile = srv;
            } else {
              loadedProfile = {
                ...loadedProfile,
                bio: srv.bio || loadedProfile.bio || '',
                photoUrl: srv.photoUrl || loadedProfile.photoUrl || '',
              };
            }
          }
        } catch {
          if (!loadedProfile && firestoreErr) {
            throw firestoreErr;
          }
        }
      }

      setProfile(loadedProfile);
      setFailedAvatarUrl(null);
      if (!editingBio) {
        setBioDraft(loadedProfile?.bio || '');
      }

      if (isOwnProfile && firebaseUser) {
        try {
          const myRes = await apiRequest<{ videos: VideoItem[] }>('/api/reservations/my', {
            requireAuth: true,
          });
          setVideos(Array.isArray(myRes?.videos) ? myRes.videos : []);
        } catch {
          setVideos([]);
        }
      } else {
        // Strict privacy: visitors never inspect another user's private/scheduled video history
        setVideos([]);
      }
    } catch (err) {
      reportFirestoreDiagnostic(err, OperationType.GET, `users/${viewingUid}`);
      if (isFirestoreNetworkError(err)) {
        setLoadError(t.profile.connectError);
      } else if (isFirestorePermissionError(err)) {
        setLoadError(t.profile.permissionError);
      } else {
        setLoadError(t.profile.loadError);
      }
      setProfile(null);
    } finally {
      setLoading(false);
    }
  }, [
    authReady,
    editingBio,
    firebaseUser,
    isOwnProfile,
    publicProfile,
    t.profile.connectError,
    t.profile.loadError,
    t.profile.permissionError,
    viewingUid,
  ]);

  useEffect(() => {
    void loadProfileData();
  }, [loadProfileData]);

  const handleSaveBio = async () => {
    await auth.authStateReady();
    const current = auth.currentUser;
    if (!current || !isOwnProfile) return;
    setSavingBio(true);
    setFeedback(null);
    try {
      const savedBio = await updateBioExplicit(bioDraft);
      setProfile((prev) => (prev ? { ...prev, bio: savedBio } : prev));
      setBioDraft(savedBio);
      setEditingBio(false);
      setFeedback({ type: 'ok', text: t.profile.bioUpdated });
    } catch (err) {
      reportFirestoreDiagnostic(err, OperationType.UPDATE, `users/${current.uid}`);
      setFeedback({
        type: 'err',
        text: isFirestorePermissionError(err)
          ? t.profile.bioPermissionError
          : err instanceof Error
          ? err.message
          : t.profile.bioUpdateError,
      });
    } finally {
      setSavingBio(false);
    }
  };

  const handlePhotoUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file || !auth.currentUser || !profile) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setFeedback({ type: 'err', text: t.profile.invalidImageFormat });
      return;
    }

    setUploadingPhoto(true);
    setFeedback({ type: 'ok', text: t.profile.uploadingPhotoStatus });
    try {
      const idToken = await auth.currentUser.getIdToken();
      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `av_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const formData = new FormData();
      formData.append('kind', 'avatar');
      formData.append('applyToProfile', 'true');
      formData.append('idempotencyKey', idempotencyKey);
      formData.append('file', file);
      const res = await uploadWithProgress('/api/media/upload', formData, idToken, () => {});
      if (!res?.mediaUrl) {
        throw new Error(t.profile.photoUploadError);
      }

      const savedUrl = await updatePhotoExplicit(
        res.mediaUrl,
        res.supabasePath || res.storagePath,
        false,
      );
      setFailedAvatarUrl(null);
      setProfile((prev) => (prev ? { ...prev, photoUrl: savedUrl } : prev));
      setFeedback({ type: 'ok', text: t.profile.photoUpdated });
    } catch (err) {
      const typedErr = err as { code?: string };
      setFeedback({
        type: 'err',
        text:
          typedErr?.code === 'AVATAR_BUCKET_NOT_FOUND'
            ? t.profile.avatarBucketNotFound
            : err instanceof Error
            ? err.message
            : t.profile.photoUploadError,
      });
    } finally {
      setUploadingPhoto(false);
    }
  };

  if (!viewingUid) {
    return (
      <div className="max-w-md mx-auto px-5 py-12 text-center space-y-4">
        <h1 className="text-xl font-display font-bold text-white">{t.profile.guestTitle}</h1>
        <p className="text-sm text-zinc-400">{t.profile.guestDesc}</p>
        <button
          type="button"
          onClick={onRequireLogin}
          className="min-h-[46px] px-6 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold"
        >
          {t.profile.guestBtn}
        </button>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="max-w-md mx-auto px-5 py-8 space-y-4">
        <div className="h-24 w-24 rounded-full bg-zinc-900 animate-pulse mx-auto" />
        <div className="h-6 w-40 bg-zinc-900 animate-pulse mx-auto rounded" />
        <div className="h-24 w-full bg-zinc-900 animate-pulse rounded-2xl" />
      </div>
    );
  }

  if (!profile) {
    const activeError = loadError || (isOwnProfile ? firestoreNotice : null);
    return (
      <div className="max-w-md mx-auto px-5 py-12 text-center space-y-4">
        <p className="text-sm text-zinc-300">
          {activeError || t.profile.channelUnavailable}
        </p>
        <div className="flex items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => void (isOwnProfile ? refreshProfile() : loadProfileData())}
            className="min-h-[44px] px-4 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold"
          >
            {t.common.retry}
          </button>
          {onBackFromVisitor && (
            <button
              type="button"
              onClick={onBackFromVisitor}
              className="min-h-[44px] px-4 rounded-xl bg-zinc-800 text-white text-sm"
            >
              {t.common.back}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-lg mx-auto px-4 py-4 pb-24 space-y-6">
      {/* Top Bar: Gear icon strictly in TOP-LEFT corner on own profile */}
      <div className="flex items-center justify-between min-h-[44px]">
        <div className="flex items-center gap-2">
          {isOwnProfile ? (
            <button
              type="button"
              data-tour="profile-settings-btn"
              onClick={() => setSettingsOpen(true)}
              aria-label={t.profile.settingsAria}
              className="min-h-[44px] min-w-[44px] rounded-xl bg-zinc-900 border border-zinc-800 hover:bg-zinc-800 flex items-center justify-center text-white"
            >
              <Settings className="w-5 h-5" />
            </button>
          ) : (
            onBackFromVisitor && (
              <button
                type="button"
                onClick={onBackFromVisitor}
                className="min-h-[44px] px-3 rounded-xl bg-zinc-900 border border-zinc-800 inline-flex items-center gap-1.5 text-sm text-zinc-200"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>{t.common.back}</span>
              </button>
            )
          )}
        </div>

        <p className="text-xs font-mono text-zinc-400">{profile.channelName}</p>
      </div>

      {feedback && (
        <div
          className={`rounded-xl border p-3 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
              : 'border-red-500/40 bg-red-950/30 text-red-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Vertical Centered Profile Header */}
      <div data-tour="profile-card" className="flex flex-col items-center text-center space-y-3">
        <div data-tour="profile-avatar" className="relative">
          {profile.photoUrl && failedAvatarUrl !== profile.photoUrl ? (
            <img
              src={profile.photoUrl}
              alt={profile.username}
              referrerPolicy="no-referrer"
              onError={() => setFailedAvatarUrl(profile.photoUrl || null)}
              className="w-24 h-24 rounded-full object-cover border-2 border-zinc-700"
            />
          ) : (
            <div className="w-24 h-24 rounded-full bg-zinc-800 border-2 border-zinc-700 flex items-center justify-center text-2xl font-display font-bold text-white">
              {profile.username.slice(0, 2).toUpperCase()}
            </div>
          )}

          {isOwnProfile && (
            <label
              title={t.profile.changePhotoTitle}
              aria-busy={uploadingPhoto}
              className={`absolute -bottom-1 -right-1 min-h-[38px] min-w-[38px] rounded-full bg-red-600 hover:bg-red-500 border-2 border-[#09090B] flex items-center justify-center text-white cursor-pointer ${
                uploadingPhoto ? 'animate-pulse opacity-75 cursor-wait' : ''
              }`}
            >
              <Camera className="w-4 h-4" />
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={(e) => void handlePhotoUpload(e)}
                disabled={uploadingPhoto}
                className="hidden"
              />
            </label>
          )}
        </div>

        <div className="space-y-1">
          <h1 className="text-2xl font-display font-bold text-white">@{profile.username}</h1>
          <p className="text-xs text-zinc-400">
            {t.profile.publicChannelLabel}{' '}
            <span className="font-mono text-zinc-200">{profile.channelName}</span>
          </p>
        </div>

        <div
          data-tour="profile-bio-edit"
          className="w-full rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 text-left space-y-2"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-zinc-400">{t.profile.biographyLabel}</span>
            {isOwnProfile && !editingBio && (
              <button
                type="button"
                onClick={() => {
                  setBioDraft(profile.bio || '');
                  setEditingBio(true);
                }}
                className="min-h-[34px] px-2.5 rounded-lg text-xs text-zinc-300 hover:text-white inline-flex items-center gap-1"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>{t.common.edit}</span>
              </button>
            )}
          </div>

          {editingBio ? (
            <div className="space-y-2.5">
              <textarea
                rows={3}
                maxLength={300}
                value={bioDraft}
                onChange={(e) => setBioDraft(e.target.value)}
                placeholder={t.profile.bioPlaceholder}
                className="w-full rounded-xl bg-zinc-950 border border-zinc-700 p-3 text-sm text-white focus:outline-none focus:border-red-500"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditingBio(false);
                    setBioDraft(profile.bio || '');
                  }}
                  className="min-h-[38px] px-3 rounded-lg bg-zinc-800 text-xs text-zinc-300"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="button"
                  disabled={savingBio}
                  onClick={() => void handleSaveBio()}
                  className="min-h-[38px] px-3.5 rounded-lg bg-red-600 text-xs font-semibold text-white inline-flex items-center gap-1 disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{savingBio ? t.common.saving : t.common.save}</span>
                </button>
              </div>
            </div>
          ) : (
            <p className="text-sm text-zinc-200 whitespace-pre-line">
              {profile.bio ? profile.bio : t.profile.noBioYet}
            </p>
          )}
        </div>
      </div>

      {/* Private Own Video History (Strictly visible only to profile owner) */}
      {isOwnProfile && (
        <section className="space-y-3">
          <h2 className="text-sm font-display font-bold text-white flex items-center gap-2">
            <Film className="w-4 h-4 text-zinc-400" />
            <span>{t.profile.myScheduledVideosTitle}</span>
          </h2>

          {videos.length === 0 ? (
            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6 text-center text-xs text-zinc-500">
              {t.profile.noScheduledVideos}
            </div>
          ) : (
            <div className="space-y-2.5">
              {videos.map((v) => {
                const statusLabel = translateVideoStatusLabel(v.status, v.displayStatusLabel, lang);
                const isActive =
                  v.status === 'scheduled' || v.status === 'approved' || v.status === 'pending_broadcast';
                return (
                  <div
                    key={v.videoId}
                    className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-3.5 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-sm font-semibold text-white truncate">{v.title}</p>
                      <p className="text-xs text-zinc-400 font-mono tabular-nums">
                        {v.segmentNumber > 0
                          ? `${t.broadcast.slotLabel} #${String(v.segmentNumber).padStart(3, '0')}`
                          : t.profile.noSlotLabel}{' '}
                        {v.cycleId ? `· ${v.cycleId} ` : ''}· {Math.round(v.durationSeconds)}s · {t.common.minutes1Short}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isActive && localSeedIds.has(v.videoId) && (
                        <button
                          type="button"
                          onClick={() => setPreviewVideo(v)}
                          aria-label={t.turnos.previewBtn}
                          className="min-h-[32px] px-2.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-white inline-flex items-center gap-1"
                        >
                          <Play className="w-3 h-3" />
                          <span>{t.profile.watchBtn}</span>
                        </button>
                      )}
                      <span
                        className={`text-xs font-semibold ${
                          isActive || v.status === 'broadcasted'
                            ? 'text-emerald-400'
                            : v.status === 'cancelled' || v.status === 'rejected'
                            ? 'text-red-400'
                            : 'text-amber-400'
                        }`}
                      >
                        {statusLabel}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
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
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">{previewVideo.title}</p>
                <p className="text-[11px] text-zinc-400 truncate">
                  {previewVideo.cycleId} · {t.broadcast.slotLabel} #{previewVideo.segmentNumber}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewVideo(null)}
                aria-label={t.common.close}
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

      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}

