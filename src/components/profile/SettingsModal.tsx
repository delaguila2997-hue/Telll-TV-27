import { useEffect, useState, type FormEvent } from 'react';
import {
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
  type ConfirmationResult,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { Bell, FileText, Globe, HelpCircle, KeyRound, LogOut, Shield, Trash2, User, X } from 'lucide-react';
import { auth, db } from '../../lib/firebase';
import { enableAndRegisterFcmPush, showCreatorPersistentNotification } from '../../lib/pushNotifications';
import { apiRequest } from '../../lib/api';
import {
  confirmPhoneReauthChallenge,
  executeSynchronizedAccountDeletion,
  reauthenticateWithPasswordOrGoogle,
  startPhoneReauthChallenge,
  type ReauthProviderKind,
} from '../../lib/accountDeletion';
import {
  isFirestorePermissionError,
  OperationType,
  reportFirestoreDiagnostic,
} from '../../lib/firestoreErrors';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import type { Language } from '../../shared/i18n';
import { COUNTRY_DIAL_CODES, validateInternationalPhone } from '../../shared/countries';
import { CURRENT_TERMS_VERSION } from '../../shared/terms';
import { LEGAL_POLICIES, type LegalPolicyId } from '../../shared/legalPolicies';
import type { NotificationItem } from '../../types/telltv';
import {
  getAdMobState,
  openAdPrivacyOptionsForm,
  subscribeAdMobState,
} from '../../lib/ads/admobService';
import { LegalPoliciesMenu, LegalPolicyDocumentView } from './LegalPolicyReader';

interface SettingsModalProps {
  onClose: () => void;
}

type SettingsSection =
  | 'menu'
  | 'account'
  | 'username'
  | 'personal'
  | 'password'
  | 'privacy'
  | 'notifications'
  | 'terms'
  | 'help'
  | 'delete';

export function SettingsModal({ onClose }: SettingsModalProps) {
  const { authReady, firebaseUser, publicProfile, privateInfo, isAdmin, refreshProfile, logOut } = useAuth();
  const { lang, t, setLanguage } = useLanguage();
  const [section, setSection] = useState<SettingsSection>('menu');
  const [activePolicy, setActivePolicy] = useState<LegalPolicyId | null>(null);
  const [busy, setBusy] = useState(false);
  const [langBusy, setLangBusy] = useState(false);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [adPrivacyRequired, setAdPrivacyRequired] = useState(
    () => getAdMobState().privacyOptionsRequired,
  );

  useEffect(() => {
    return subscribeAdMobState((next) => {
      setAdPrivacyRequired(next.privacyOptionsRequired);
    });
  }, []);

  // Username change
  const [newUsername, setNewUsername] = useState(publicProfile?.username || '');

  // Personal info
  const [fullName, setFullName] = useState(privateInfo?.fullName || '');
  const [dialCode, setDialCode] = useState(privateInfo?.phoneCountryCode || '+1');
  const [phoneNumber, setPhoneNumber] = useState(privateInfo?.phoneNumber || '');
  const [location, setLocation] = useState(privateInfo?.location || publicProfile?.location || '');

  // Password change
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');

  // Privacy & notifications
  const [privacyPublic, setPrivacyPublic] = useState(privateInfo?.privacyPublicProfile ?? true);
  const [notifEnabled, setNotifEnabled] = useState(privateInfo?.notificationsEnabled ?? true);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const isPrimaryCreator = firebaseUser?.email?.trim().toLowerCase() === 'delaguila2997@gmail.com';

  // Delete confirmation & recent reauthentication
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [reauthProvider, setReauthProvider] = useState<ReauthProviderKind | null>(null);
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthPhoneConfirm, setReauthPhoneConfirm] = useState<ConfirmationResult | null>(null);
  const [reauthOtpCode, setReauthOtpCode] = useState('');

  useEffect(() => {
    if (section !== 'notifications' || !authReady || !auth.currentUser) return;
    const uid = auth.currentUser.uid;
    const q = query(
      collection(db, 'notifications'),
      where('userId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(20),
    );
    getDocs(q)
      .then((snap) => setNotifications(snap.docs.map((d) => d.data() as NotificationItem)))
      .catch((err) => {
        reportFirestoreDiagnostic(err, OperationType.LIST, 'notifications');
        setNotifications([]);
      });
  }, [authReady, section]);

  const handleLanguageSelect = async (nextLang: Language) => {
    setLangBusy(true);
    setMsg(null);
    try {
      await setLanguage(nextLang);
      const nextDict = nextLang === 'es'
        ? 'Preferencia de idioma actualizada.'
        : 'Language preference updated.';
      setMsg({ type: 'ok', text: nextDict });
    } catch {
      setMsg({ type: 'err', text: t.settings.languageSaveError });
    } finally {
      setLangBusy(false);
    }
  };

  const handleUsernameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await auth.authStateReady();
    const current = auth.currentUser;
    if (!current || !publicProfile) return;
    const uid = current.uid;

    const clean = newUsername.trim().toLowerCase();
    if (clean === publicProfile.username) {
      setMsg({ type: 'err', text: t.settings.sameUsernameErr });
      return;
    }
    if (!/^[a-z0-9_]{3,30}$/.test(clean)) {
      setMsg({ type: 'err', text: t.settings.invalidUsernameErr });
      return;
    }

    setBusy(true);
    setMsg(null);
    const oldUsername = publicProfile.username;
    try {
      const check = await apiRequest<{ available: boolean; reason?: string }>(
        `/api/auth/check-username/${encodeURIComponent(clean)}`,
        { requireAuth: true },
      );
      if (!check.available) {
        setMsg({ type: 'err', text: check.reason || t.settings.usernameUnavailableErr });
        setBusy(false);
        return;
      }

      const newHandleSnap = await getDoc(doc(db, 'usernames', clean));
      if (newHandleSnap.exists() && newHandleSnap.data()?.uid !== uid) {
        setMsg({ type: 'err', text: t.settings.usernameUnavailableErr });
        setBusy(false);
        return;
      }

      const newChannel = `channel${clean}`;
      let claimedNewHandle = false;
      let updatedUserDoc = false;

      try {
        await setDoc(doc(db, 'usernames', clean), {
          uid,
          username: clean,
          channelName: newChannel,
          updatedAt: serverTimestamp(),
        });
        claimedNewHandle = true;

        await updateDoc(doc(db, 'users', uid), {
          username: clean,
          channelName: newChannel,
          updatedAt: serverTimestamp(),
        });
        updatedUserDoc = true;

        await apiRequest('/api/auth/sync-index', {
          method: 'POST',
          requireAuth: true,
          body: JSON.stringify({
            username: clean,
            phoneE164: privateInfo?.phoneE164 || undefined,
          }),
        });
      } catch (syncOrWriteErr) {
        if (updatedUserDoc && oldUsername) {
          await updateDoc(doc(db, 'users', uid), {
            username: oldUsername,
            channelName: `channel${oldUsername}`,
            updatedAt: serverTimestamp(),
          }).catch(() => {});
        }
        if (claimedNewHandle) {
          await deleteDoc(doc(db, 'usernames', clean)).catch(() => {});
        }
        throw syncOrWriteErr;
      }

      if (oldUsername && oldUsername !== clean) {
        const oldHandleRef = doc(db, 'usernames', oldUsername);
        const oldHandleSnap = await getDoc(oldHandleRef);
        if (oldHandleSnap.exists() && oldHandleSnap.data()?.uid === uid) {
          await deleteDoc(oldHandleRef);
        }
      }

      await refreshProfile();
      setMsg({
        type: 'ok',
        text: `${t.settings.usernameUpdatedPrefix} @${clean} (${newChannel}).`,
      });
    } catch (err) {
      reportFirestoreDiagnostic(err, OperationType.WRITE, `users/${uid}`);
      setMsg({
        type: 'err',
        text: isFirestorePermissionError(err)
          ? t.profile.permissionError
          : err instanceof Error
          ? err.message
          : t.settings.usernameUnavailableErr,
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePersonalSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await auth.authStateReady();
    const current = auth.currentUser;
    if (!current || !publicProfile) return;
    const uid = current.uid;

    const phoneCheck = validateInternationalPhone(dialCode, phoneNumber, lang);
    if (!phoneCheck.valid) {
      setMsg({ type: 'err', text: phoneCheck.error || t.settings.personalSaveError });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      await apiRequest('/api/auth/sync-index', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({
          username: publicProfile.username,
          phoneE164: phoneCheck.e164,
          fullName: fullName.trim(),
          location: location.trim(),
        }),
      });

      try {
        await setDoc(
          doc(db, 'users', uid, 'private', 'info'),
          {
            uid,
            phoneCountryCode: dialCode,
            phoneNumber: phoneCheck.cleanDigits,
            phoneE164: phoneCheck.e164,
            updatedAt: serverTimestamp(),
          },
          { merge: true },
        );
      } catch (privErr) {
        reportFirestoreDiagnostic(privErr, OperationType.UPDATE, `users/${uid}/private/info`);
      }

      await refreshProfile();
      setMsg({ type: 'ok', text: t.settings.personalSaved });
    } catch (err) {
      setMsg({ type: 'err', text: err instanceof Error ? err.message : t.settings.personalSaveError });
    } finally {
      setBusy(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!auth.currentUser || !auth.currentUser.email) return;
    if (nextPassword.length < 6) {
      setMsg({ type: 'err', text: t.settings.passwordTooShortErr });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const cred = EmailAuthProvider.credential(auth.currentUser.email, currentPassword);
      await reauthenticateWithCredential(auth.currentUser, cred);
      await updatePassword(auth.currentUser, nextPassword);
      setCurrentPassword('');
      setNextPassword('');
      setMsg({ type: 'ok', text: t.settings.passwordUpdated });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : t.settings.passwordUpdateError,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleEnableCreatorPush = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const result = await enableAndRegisterFcmPush();
      if (result.status === 'registered') {
        if (result.platform === 'android') {
          const notificationVisible = await showCreatorPersistentNotification();
          if (!notificationVisible) {
            setMsg({ type: 'err', text: 'Los avisos se registraron, pero Android no pudo mostrar la notificación fija. Revisa el permiso de notificaciones.' });
            return;
          }
        }
        setMsg({
          type: 'ok',
          text: 'Avisos privados de Tell TV activados en este dispositivo.',
        });
      } else {
        setMsg({
          type: 'err',
          text:
            result.status === 'denied'
              ? 'Permite las notificaciones de Tell TV en Android para recibir los avisos privados.'
              : result.detail || 'No se pudieron activar las notificaciones en este dispositivo.',
        });
      }
    } catch (error) {
      setMsg({
        type: 'err',
        text: error instanceof Error ? error.message : 'No se pudieron activar las notificaciones.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSavePreferences = async () => {
    if (!firebaseUser) return;
    setBusy(true);
    setMsg(null);
    try {
      await setDoc(doc(db, 'users', firebaseUser.uid, 'private', 'info'), {
        uid: firebaseUser.uid,
        privacyPublicProfile: privacyPublic,
        notificationsEnabled: notifEnabled,
        updatedAt: serverTimestamp(),
      }, { merge: true });
      await refreshProfile();
      setMsg({ type: 'ok', text: t.settings.preferencesUpdated });
    } catch (err) {
      reportFirestoreDiagnostic(err, OperationType.UPDATE, `users/${firebaseUser.uid}/private/info`);
      setMsg({
        type: 'err',
        text: isFirestorePermissionError(err) ? t.profile.permissionError : t.settings.preferencesSaveError,
      });
    } finally {
      setBusy(false);
    }
  };

  const isDeleteKeywordValid = (() => {
    const normalized = deleteConfirmText.trim().toUpperCase();
    return normalized === 'DELETE' || normalized === 'ELIMINAR';
  })();

  const runSynchronizedDeletion = async () => {
    await auth.authStateReady();
    const current = auth.currentUser;
    if (!current) return;

    const outcome = await executeSynchronizedAccountDeletion({
      user: current,
      username: publicProfile?.username,
    });

    if (outcome.kind === 'requires_recent_login') {
      setReauthProvider(outcome.provider);
      setReauthPhoneConfirm(null);
      setReauthOtpCode('');
      setMsg({ type: 'err', text: outcome.error });
      return;
    }

    const serverRes = outcome.response;
    if (!serverRes.fullyDeleted) {
      const authCleared = !serverRes.pendingSystems.includes('firebase_auth');
      setMsg({
        type: 'err',
        text: `${t.auth.pendingStillRemaining} ${serverRes.pendingSystems.join(', ')}.`,
      });
      if (authCleared) {
        await logOut();
      }
      return;
    }

    setReauthProvider(null);
    await logOut();
    onClose();
  };

  const handleDeleteAccount = async () => {
    await auth.authStateReady();
    const current = auth.currentUser;
    if (!current || !isDeleteKeywordValid) return;

    setBusy(true);
    setMsg(null);
    try {
      await runSynchronizedDeletion();
    } catch (err) {
      reportFirestoreDiagnostic(err, OperationType.WRITE, `users/${current.uid}`);
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : t.auth.couldNotCompleteDeletion,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmReauthAndDelete = async (e?: FormEvent) => {
    e?.preventDefault();
    await auth.authStateReady();
    const current = auth.currentUser;
    if (!current || !reauthProvider) return;

    setBusy(true);
    setMsg(null);
    try {
      if (reauthProvider === 'phone') {
        if (!reauthPhoneConfirm) {
          const challenge = await startPhoneReauthChallenge(
            current,
            'telltv-delete-recaptcha-container',
          );
          setReauthPhoneConfirm(challenge.confirmationResult);
          setMsg({
            type: 'ok',
            text: t.auth.smsSentInfo,
          });
          return;
        }
        await confirmPhoneReauthChallenge(current, reauthPhoneConfirm, reauthOtpCode);
      } else {
        await reauthenticateWithPasswordOrGoogle(current, reauthProvider, reauthPassword);
      }

      setReauthPassword('');
      setReauthOtpCode('');
      setReauthPhoneConfirm(null);
      await runSynchronizedDeletion();
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : t.auth.couldNotCompleteDeletion,
      });
    } finally {
      setBusy(false);
    }
  };

  const menuItems: Array<{ id: SettingsSection; label: string; icon: typeof User }> = [
    { id: 'account', label: t.settings.menuAccount, icon: User },
    { id: 'username', label: t.settings.menuUsername, icon: User },
    { id: 'personal', label: t.settings.menuPersonal, icon: User },
    { id: 'password', label: t.settings.menuPassword, icon: KeyRound },
    { id: 'privacy', label: t.settings.menuPrivacy, icon: Shield },
    { id: 'notifications', label: isPrimaryCreator ? 'Avisos privados del creador' : t.settings.menuNotifications, icon: Bell },
    { id: 'terms', label: t.settings.menuTerms, icon: FileText },
    { id: 'help', label: t.settings.menuHelp, icon: HelpCircle },
    { id: 'delete', label: t.settings.menuDelete, icon: Trash2 },
  ];

  const headerTitle =
    section === 'terms'
      ? activePolicy
        ? LEGAL_POLICIES[activePolicy].menuTitle
        : t.settings.menuTerms
      : t.settings.title;

  const isReadingPolicy = section === 'terms' && activePolicy !== null;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div
        className={`w-full ${
          isReadingPolicy ? 'max-w-2xl' : 'max-w-md'
        } bg-zinc-950 border border-zinc-800 rounded-t-3xl sm:rounded-3xl p-5 pb-safe max-h-[90dvh] overflow-y-auto space-y-4`}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            {section !== 'menu' && (
              <button
                type="button"
                onClick={() => {
                  if (section === 'terms' && activePolicy) {
                    setActivePolicy(null);
                  } else {
                    setSection('menu');
                    setActivePolicy(null);
                  }
                  setMsg(null);
                }}
                className="text-xs text-zinc-400 hover:text-white underline mr-1 shrink-0"
              >
                {t.common.back}
              </button>
            )}
            <h2 className="text-lg font-display font-bold text-white truncate">{headerTitle}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.settings.closeAria}
            className="min-h-[40px] min-w-[40px] rounded-full bg-zinc-900 flex items-center justify-center text-zinc-400 hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {msg && (
          <div
            className={`rounded-xl border p-3 text-xs ${
              msg.type === 'ok'
                ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
                : 'border-red-500/40 bg-red-950/30 text-red-200'
            }`}
          >
            {msg.text}
          </div>
        )}

        {section === 'menu' && (
          <div className="space-y-3">
            {/* Prominent Language Selector */}
            <div className="rounded-xl bg-zinc-900/90 border border-zinc-800 p-3.5 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Globe className="w-4 h-4 text-red-500 shrink-0" />
                <span>{t.settings.languageSectionTitle}</span>
              </div>
              <p className="text-[11px] text-zinc-400 leading-relaxed">
                {t.settings.languageSectionDesc}
              </p>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { code: 'en', label: 'English' },
                    { code: 'es', label: 'Español' },
                  ] as const
                ).map((opt) => {
                  const selected = lang === opt.code;
                  return (
                    <button
                      key={opt.code}
                      type="button"
                      disabled={langBusy}
                      onClick={() => void handleLanguageSelect(opt.code)}
                      className={`min-h-[40px] px-3 rounded-lg text-xs font-semibold border transition-colors ${
                        selected
                          ? 'bg-red-600 text-white border-red-500'
                          : 'bg-zinc-950 text-zinc-300 border-zinc-800 hover:text-white hover:border-zinc-700'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              {menuItems.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSection(item.id)}
                    className={`w-full min-h-[48px] px-3.5 rounded-xl bg-zinc-900/70 hover:bg-zinc-900 border border-zinc-800/80 flex items-center gap-3 text-sm text-left ${
                      item.id === 'delete' ? 'text-red-400' : 'text-zinc-100'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}

              <button
                type="button"
                onClick={async () => {
                  await logOut();
                  onClose();
                }}
                className="w-full min-h-[48px] px-3.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 flex items-center gap-3 text-sm font-semibold text-white mt-3"
              >
                <LogOut className="w-4 h-4" />
                <span>{t.common.signOut}</span>
              </button>
            </div>
          </div>
        )}

        {section === 'account' && (
          <div className="space-y-3 text-sm">
            <div className="rounded-xl bg-zinc-900 border border-zinc-800 p-3.5 space-y-2">
              <p className="text-xs text-zinc-400">{t.settings.usernameLabel}</p>
              <p className="font-mono text-white">@{publicProfile?.username}</p>
              <p className="text-xs text-zinc-400 pt-1">{t.settings.autoPublicChannelLabel}</p>
              <p className="font-mono text-white">{publicProfile?.channelName}</p>
              <p className="text-xs text-zinc-400 pt-1">{t.settings.emailLabel}</p>
              <p className="text-white">{privateInfo?.email || firebaseUser?.email}</p>
            </div>
          </div>
        )}

        {section === 'username' && (
          <form onSubmit={handleUsernameSubmit} className="space-y-4">
            <p className="text-xs text-zinc-400">
              {t.settings.usernameChangeDescPrefix} ({`channel${newUsername || '...'}`}).
            </p>
            <input
              type="text"
              required
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
              className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white font-mono"
            />
            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[46px] rounded-xl bg-red-600 text-white text-sm font-semibold"
            >
              {busy ? t.settings.updatingBtn : t.settings.checkAndUpdateBtn}
            </button>
          </form>
        )}

        {section === 'personal' && (
          <form onSubmit={handlePersonalSubmit} className="space-y-3.5">
            <input
              type="text"
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder={t.settings.fullNamePlaceholder}
              className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
            />
            <div className="grid grid-cols-5 gap-2">
              <select
                value={dialCode}
                onChange={(e) => setDialCode(e.target.value)}
                className="col-span-2 min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-2 text-sm text-white"
              >
                {COUNTRY_DIAL_CODES.map((c) => (
                  <option key={`${c.code}-${c.dialCode}`} value={c.dialCode}>
                    {c.dialCode} ({c.code})
                  </option>
                ))}
              </select>
              <input
                type="tel"
                required
                value={phoneNumber}
                onChange={(e) => setPhoneNumber(e.target.value)}
                className="col-span-3 min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3 text-sm text-white font-mono"
              />
            </div>
            <input
              type="text"
              required
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder={t.settings.locationPlaceholder}
              className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
            />
            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[46px] rounded-xl bg-red-600 text-white text-sm font-semibold"
            >
              {busy ? t.common.saving : t.settings.savePersonalBtn}
            </button>
          </form>
        )}

        {section === 'password' && (
          <form onSubmit={handlePasswordSubmit} className="space-y-3.5">
            <p className="text-xs text-zinc-400">
              {t.settings.passwordDesc}
            </p>
            <input
              type="password"
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              placeholder={t.settings.currentPasswordPlaceholder}
              className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
            />
            <input
              type="password"
              required
              minLength={6}
              value={nextPassword}
              onChange={(e) => setNextPassword(e.target.value)}
              placeholder={t.settings.newPasswordPlaceholder}
              className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
            />
            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[46px] rounded-xl bg-red-600 text-white text-sm font-semibold"
            >
              {busy ? t.common.saving : t.settings.updatePasswordBtn}
            </button>
          </form>
        )}

        {section === 'privacy' && (
          <div className="space-y-4">
            <label className="flex items-center justify-between gap-3 rounded-xl bg-zinc-900 border border-zinc-800 p-3.5">
              <span className="text-sm text-zinc-200">{t.settings.privacyPublicChannelToggle}</span>
              <input
                type="checkbox"
                checked={privacyPublic}
                onChange={(e) => setPrivacyPublic(e.target.checked)}
                className="h-4 w-4 accent-red-600"
              />
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSavePreferences()}
              className="w-full min-h-[46px] rounded-xl bg-red-600 text-white text-sm font-semibold"
            >
              {busy ? t.common.saving : t.settings.savePrivacyBtn}
            </button>
            {!isAdmin && adPrivacyRequired && (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  const res = await openAdPrivacyOptionsForm();
                  if (!res.ok) {
                    setMsg({ type: 'err', text: res.error || t.settings.adPrivacyOptionsError });
                  }
                }}
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-semibold"
              >
                {t.settings.adPrivacyOptionsBtn}
              </button>
            )}
          </div>
        )}

        {section === 'notifications' && (
          <div className="space-y-4">
            {isPrimaryCreator && (
              <div className="rounded-xl border border-red-500/30 bg-red-950/20 p-3.5 space-y-2">
                <p className="text-sm font-semibold text-white">Avisos privados del creador</p>
                <p className="text-xs text-zinc-300 leading-relaxed">
                  Recibe una notificación cuando un video de los participantes entre en la cola. Solo esta cuenta recibe estos avisos.
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleEnableCreatorPush()}
                  className="w-full min-h-[44px] rounded-xl bg-red-600 text-white text-xs font-semibold disabled:opacity-50"
                >
                  {busy ? 'Activando…' : 'Activar avisos privados'}
                </button>
              </div>
            )}
            <label className="flex items-center justify-between gap-3 rounded-xl bg-zinc-900 border border-zinc-800 p-3.5">
              <span className="text-sm text-zinc-200">{t.settings.notifAlertsToggle}</span>
              <input
                type="checkbox"
                checked={notifEnabled}
                onChange={(e) => setNotifEnabled(e.target.checked)}
                className="h-4 w-4 accent-red-600"
              />
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSavePreferences()}
              className="w-full min-h-[44px] rounded-xl bg-zinc-800 text-white text-xs font-semibold"
            >
              {busy ? t.common.saving : t.settings.savePreferenceBtn}
            </button>

            <div className="space-y-2 pt-2">
              <p className="text-xs font-semibold text-zinc-400">{t.settings.recentNotificationsTitle}</p>
              {notifications.length === 0 ? (
                <p className="text-xs text-zinc-500">{t.settings.noNotifications}</p>
              ) : (
                notifications.map((n) => (
                  <div key={n.notificationId} className="rounded-xl bg-zinc-900 border border-zinc-800 p-3">
                    <p className="text-xs font-semibold text-white">{n.title}</p>
                    <p className="text-xs text-zinc-400 mt-0.5">{n.message}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {section === 'terms' && !activePolicy && (
          <LegalPoliciesMenu
            acceptedVersionLabel={t.settings.acceptedVersionLabel}
            acceptedVersion={publicProfile?.termsAcceptedVersion || CURRENT_TERMS_VERSION}
            onSelect={(id) => setActivePolicy(id)}
          />
        )}

        {section === 'terms' && activePolicy && (
          <LegalPolicyDocumentView
            policyId={activePolicy}
            acceptedVersion={publicProfile?.termsAcceptedVersion || CURRENT_TERMS_VERSION}
          />
        )}

        {section === 'help' && (
          <div className="space-y-2.5 text-xs text-zinc-300 leading-relaxed">
            <p>
              <strong>{t.settings.helpScheduleTitle}</strong> {t.settings.helpScheduleBody}
            </p>
            <p>
              <strong>{t.settings.helpLimitTitle}</strong> {t.settings.helpLimitBody}
            </p>
            <p>
              <strong>{t.settings.helpUploadTitle}</strong> {t.settings.helpUploadBody}
            </p>
          </div>
        )}

        {section === 'delete' && (
          <div className="space-y-4">
            <p className="text-xs text-zinc-300 leading-relaxed">
              {t.settings.deleteWarning}
            </p>
            <div id="telltv-delete-recaptcha-container" />
            {reauthProvider ? (
              <form onSubmit={handleConfirmReauthAndDelete} className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-950/20 p-3.5">
                <p className="text-xs font-semibold text-amber-200">
                  {t.settings.reauthRequiredTitle}
                </p>
                {reauthProvider === 'password' && (
                  <>
                    <p className="text-xs text-zinc-300">
                      {t.settings.reauthPasswordDesc} ({firebaseUser?.email})
                    </p>
                    <input
                      type="password"
                      required
                      value={reauthPassword}
                      onChange={(e) => setReauthPassword(e.target.value)}
                      placeholder={t.settings.currentPasswordPlaceholder}
                      className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
                    />
                    <button
                      type="submit"
                      disabled={busy || !reauthPassword}
                      className="w-full min-h-[46px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold disabled:opacity-40"
                    >
                      {busy ? t.settings.verifyingDeletingBtn : t.settings.confirmPassDeleteBtn}
                    </button>
                  </>
                )}
                {reauthProvider === 'google.com' && (
                  <>
                    <p className="text-xs text-zinc-300">
                      {t.settings.reauthGoogleDesc}
                    </p>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleConfirmReauthAndDelete()}
                      className="w-full min-h-[46px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold disabled:opacity-40"
                    >
                      {busy ? t.settings.verifyingDeletingBtn : t.settings.confirmGoogleDeleteBtn}
                    </button>
                  </>
                )}
                {reauthProvider === 'phone' && (
                  <>
                    <p className="text-xs text-zinc-300">
                      {t.settings.reauthPhoneDesc} ({firebaseUser?.phoneNumber})
                    </p>
                    {reauthPhoneConfirm && (
                      <input
                        type="text"
                        required
                        maxLength={8}
                        value={reauthOtpCode}
                        onChange={(e) => setReauthOtpCode(e.target.value.replace(/\D/g, ''))}
                        placeholder={t.settings.smsCodePlaceholder}
                        className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-center font-mono text-sm text-white"
                      />
                    )}
                    <button
                      type="submit"
                      disabled={busy}
                      className="w-full min-h-[46px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold disabled:opacity-40"
                    >
                      {busy
                        ? t.common.processing
                        : reauthPhoneConfirm
                        ? t.settings.verifyCodeDeleteBtn
                        : t.settings.sendSmsConfirmBtn}
                    </button>
                  </>
                )}
              </form>
            ) : (
              <>
                <input
                  type="text"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder={t.settings.deletePlaceholder}
                  className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-red-900/60 px-3.5 text-sm text-white"
                />
                <button
                  type="button"
                  disabled={busy || !isDeleteKeywordValid}
                  onClick={() => void handleDeleteAccount()}
                  className="w-full min-h-[46px] rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold disabled:opacity-40"
                >
                  {busy ? t.settings.deletingAccountBtn : t.settings.confirmDeleteAccountBtn}
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

