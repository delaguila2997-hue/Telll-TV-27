import { useEffect, useState, type FormEvent } from 'react';
import {
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  type ConfirmationResult,
} from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import {
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  Lock,
  Mail,
  Phone,
  Trash2,
  UserCheck,
} from 'lucide-react';
import { auth, db } from '../../lib/firebase';
import { apiRequest } from '../../lib/api';
import {
  confirmPhoneReauthChallenge,
  detectPrimaryAuthProvider,
  executeSynchronizedAccountDeletion,
  reauthenticateWithPasswordOrGoogle,
  startPhoneReauthChallenge,
  type ReauthProviderKind,
} from '../../lib/accountDeletion';
import { isFirestorePermissionError, OperationType, reportFirestoreDiagnostic } from '../../lib/firestoreErrors';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { COUNTRY_DIAL_CODES, validateInternationalPhone } from '../../shared/countries';
import { mapFirebaseAuthError } from '../../shared/i18n';
import { CURRENT_TERMS_VERSION, getTellTvTerms } from '../../shared/terms';
import { TellTvLogo } from '../TellTvLogo';

export type AuthViewMode =
  | 'register'
  | 'login'
  | 'complete_profile'
  | 'verify_email'
  | 'accept_terms'
  | 'complete_deletion';

interface AuthModalViewsProps {
  mode: AuthViewMode;
  onChangeMode: (mode: AuthViewMode) => void;
  onBackToWelcome: () => void;
  onForceWelcome?: () => void;
  onAuthenticated: () => void;
}

const PENDING_REG_KEY = 'telltv_pending_registration_v1';

export function AuthModalViews({
  mode,
  onChangeMode,
  onBackToWelcome,
  onForceWelcome,
  onAuthenticated,
}: AuthModalViewsProps) {
  const { lang, t, setLanguage } = useLanguage();
  const terms = getTellTvTerms(lang);
  const {
    authReady,
    firebaseUser,
    firestoreNotice,
    pendingAccountDeletion,
    signInGoogle,
    completeRegistrationProfile,
    acceptCurrentTerms,
    refreshProfile,
    logOut,
  } = useAuth();

  // Registration state
  const [fullName, setFullName] = useState(firebaseUser?.displayName || '');
  const [username, setUsername] = useState('');
  const [usernameStatus, setUsernameStatus] = useState<{ checking: boolean; available: boolean | null; msg: string }>({
    checking: false,
    available: null,
    msg: '',
  });
  const [dialCode, setDialCode] = useState('+1');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [location, setLocation] = useState('');
  const [email, setEmail] = useState(firebaseUser?.email || '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);

  // Login state
  const [loginMethod, setLoginMethod] = useState<'email' | 'username' | 'phone'>('email');
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginDialCode, setLoginDialCode] = useState('+1');
  const [loginPassword, setLoginPassword] = useState('');

  // Recovery state
  const [showRecovery, setShowRecovery] = useState(false);
  const [recoveryMethod, setRecoveryMethod] = useState<'email' | 'phone'>('email');
  const [recoveryTarget, setRecoveryTarget] = useState('');
  const [recoveryDialCode, setRecoveryDialCode] = useState('+1');
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState('');

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Pending deletion completion & reauthentication state
  const [pendingReauthProvider, setPendingReauthProvider] = useState<ReauthProviderKind | null>(null);
  const [pendingReauthPassword, setPendingReauthPassword] = useState('');
  const [pendingPhoneConfirm, setPendingPhoneConfirm] = useState<ConfirmationResult | null>(null);
  const [pendingPhoneOtp, setPendingPhoneOtp] = useState('');

  useEffect(() => {
    if (firebaseUser) {
      if (!fullName && firebaseUser.displayName) setFullName(firebaseUser.displayName);
      if (!email && firebaseUser.email) setEmail(firebaseUser.email);
    }
  }, [firebaseUser, fullName, email]);

  // Live username availability check (backend + Cloud Firestore usernames/)
  useEffect(() => {
    const clean = username.trim().toLowerCase();
    if (!clean) {
      setUsernameStatus({ checking: false, available: null, msg: '' });
      return;
    }
    if (!/^[a-z0-9_]{3,30}$/.test(clean)) {
      setUsernameStatus({
        checking: false,
        available: false,
        msg: t.auth.usernameInvalidFormat,
      });
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setUsernameStatus({ checking: true, available: null, msg: t.auth.checkingAvailability });
      try {
        const res = await apiRequest<{ available: boolean; channelName?: string }>(
          `/api/auth/check-username/${encodeURIComponent(clean)}`,
        );
        if (cancelled) return;
        if (!res.available) {
          setUsernameStatus({
            checking: false,
            available: false,
            msg: t.auth.usernameTaken,
          });
          return;
        }

        if (!authReady || !auth.currentUser) {
          setUsernameStatus({
            checking: false,
            available: true,
            msg: `${t.auth.availableChannelPrefix} channel${clean}`,
          });
          return;
        }

        try {
          const fsSnap = await getDoc(doc(db, 'usernames', clean));
          if (cancelled) return;
          if (fsSnap.exists() && fsSnap.data()?.uid !== auth.currentUser?.uid) {
            setUsernameStatus({
              checking: false,
              available: false,
              msg: t.auth.usernameTaken,
            });
            return;
          }
          setUsernameStatus({
            checking: false,
            available: true,
            msg: `${t.auth.availableChannelPrefix} channel${clean}`,
          });
        } catch (fsErr) {
          if (cancelled) return;
          reportFirestoreDiagnostic(fsErr, OperationType.GET, `usernames/${clean}`);
          if (isFirestorePermissionError(fsErr)) {
            setUsernameStatus({
              checking: false,
              available: null,
              msg: t.auth.firestoreUsernamesBlocked,
            });
          } else {
            setUsernameStatus({
              checking: false,
              available: res.available,
              msg: `${t.auth.availableChannelPrefix} channel${clean}`,
            });
          }
        }
      } catch {
        if (!cancelled) {
          setUsernameStatus({ checking: false, available: null, msg: '' });
        }
      }
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [authReady, t.auth, username]);

  const handleGoogleContinue = async () => {
    setErrorMsg(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      await signInGoogle();
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/operation-not-allowed' || code === 'auth/configuration-not-found') {
        setErrorMsg(t.auth.googleNotEnabled);
      } else {
        setErrorMsg(mapFirebaseAuthError(err, t.auth.googleFallbackError, lang));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleScratchRegister = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);

    if (fullName.trim().length < 2) {
      setErrorMsg(t.auth.validationFullName);
      return;
    }
    const cleanUsername = username.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,30}$/.test(cleanUsername)) {
      setErrorMsg(t.auth.validationUsername);
      return;
    }
    if (usernameStatus.available === false) {
      setErrorMsg(t.auth.validationUsernameTaken);
      return;
    }

    const phoneValidation = validateInternationalPhone(dialCode, phoneNumber, lang);
    if (!phoneValidation.valid) {
      setErrorMsg(phoneValidation.error || t.auth.validationIdentifierPassword);
      return;
    }
    if (!location.trim()) {
      setErrorMsg(t.auth.validationLocation);
      return;
    }
    if (!email.trim().includes('@')) {
      setErrorMsg(t.auth.validationEmail);
      return;
    }
    if (password.length < 6) {
      setErrorMsg(t.auth.validationPassword);
      return;
    }
    if (!termsAccepted) {
      setErrorMsg(t.auth.validationTerms);
      return;
    }

    setBusy(true);
    try {
      sessionStorage.setItem(
        PENDING_REG_KEY,
        JSON.stringify({
          fullName: fullName.trim(),
          username: cleanUsername,
          phoneCountryCode: dialCode,
          phoneNumber: phoneValidation.cleanDigits,
          phoneE164: phoneValidation.e164,
          location: location.trim(),
          termsAccepted: true,
        }),
      );

      const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
      await auth.authStateReady();
      await cred.user.getIdToken(true);
      if (!cred.user.emailVerified) {
        await sendEmailVerification(cred.user);
        onChangeMode('verify_email');
        setInfoMsg(t.auth.verifyEmailSentInfo);
      } else {
        await completeRegistrationProfile({
          fullName: fullName.trim(),
          username: cleanUsername,
          phoneCountryCode: dialCode,
          phoneNumber: phoneValidation.cleanDigits,
          phoneE164: phoneValidation.e164,
          location: location.trim(),
          termsAccepted: true,
        });
        sessionStorage.removeItem(PENDING_REG_KEY);
        onAuthenticated();
      }
    } catch (err: unknown) {
      setErrorMsg(mapFirebaseAuthError(err, t.auth.createAccountFallbackError, lang));
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteProfile = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (fullName.trim().length < 2) {
      setErrorMsg(t.auth.validationFullName);
      return;
    }
    const cleanUsername = username.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,30}$/.test(cleanUsername)) {
      setErrorMsg(t.auth.validationUsername);
      return;
    }
    const phoneValidation = validateInternationalPhone(dialCode, phoneNumber, lang);
    if (!phoneValidation.valid) {
      setErrorMsg(phoneValidation.error || t.auth.validationIdentifierPassword);
      return;
    }
    if (!location.trim()) {
      setErrorMsg(t.auth.validationLocation);
      return;
    }
    if (!termsAccepted) {
      setErrorMsg(t.auth.validationTerms);
      return;
    }

    setBusy(true);
    try {
      await completeRegistrationProfile({
        fullName: fullName.trim(),
        username: cleanUsername,
        phoneCountryCode: dialCode,
        phoneNumber: phoneValidation.cleanDigits,
        phoneE164: phoneValidation.e164,
        location: location.trim(),
        termsAccepted: true,
      });
      sessionStorage.removeItem(PENDING_REG_KEY);
      onAuthenticated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t.auth.saveProfileFallbackError);
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyEmailRefresh = async () => {
    setErrorMsg(null);
    setBusy(true);
    try {
      await refreshProfile();
      const user = auth.currentUser;
      if (!user || !user.emailVerified) {
        setErrorMsg(t.auth.verifyNotYet);
        return;
      }
      const pendingRaw = sessionStorage.getItem(PENDING_REG_KEY);
      if (pendingRaw) {
        const pending = JSON.parse(pendingRaw);
        await completeRegistrationProfile(pending);
        sessionStorage.removeItem(PENDING_REG_KEY);
        onAuthenticated();
      } else {
        onChangeMode('complete_profile');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t.auth.verifyError);
    } finally {
      setBusy(false);
    }
  };

  const handleLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    if (!loginIdentifier.trim() || !loginPassword) {
      setErrorMsg(t.auth.validationIdentifierPassword);
      return;
    }

    setBusy(true);
    try {
      let emailToAuth = loginIdentifier.trim();
      if (loginMethod !== 'email') {
        let resolvedId = loginIdentifier.trim();
        if (loginMethod === 'phone') {
          const check = validateInternationalPhone(loginDialCode, resolvedId, lang);
          if (!check.valid) {
            setErrorMsg(check.error || t.auth.validationIdentifierPassword);
            setBusy(false);
            return;
          }
          resolvedId = check.e164;
        }
        const resolved = await apiRequest<{ email: string }>('/api/auth/login-with-identifier', {
          method: 'POST',
          body: JSON.stringify({
            identifier: resolvedId,
            identifierType: loginMethod,
            password: loginPassword,
          }),
        });
        emailToAuth = resolved.email;
      }

      const cred = await signInWithEmailAndPassword(auth, emailToAuth, loginPassword);
      await auth.authStateReady();
      await cred.user.getIdToken(true);
      await refreshProfile();
      onAuthenticated();
    } catch (err: unknown) {
      setErrorMsg(mapFirebaseAuthError(err, t.auth.loginFallbackError, lang));
    } finally {
      setBusy(false);
    }
  };

  const handleRecoveryRequest = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setInfoMsg(null);
    setBusy(true);
    try {
      if (recoveryMethod === 'email') {
        await sendPasswordResetEmail(auth, recoveryTarget.trim());
        setInfoMsg(t.auth.recoveryEmailSentInfo);
      } else {
        const phoneCheck = validateInternationalPhone(recoveryDialCode, recoveryTarget, lang);
        if (!phoneCheck.valid) {
          setErrorMsg(phoneCheck.error || t.auth.validationIdentifierPassword);
          setBusy(false);
          return;
        }
        const res = await apiRequest<{ message?: string }>('/api/auth/recovery/request', {
          method: 'POST',
          body: JSON.stringify({ method: 'phone', target: phoneCheck.e164 }),
        });
        setOtpSent(true);
        setInfoMsg(res.message || t.auth.codeSentInfo);
      }
    } catch (err) {
      setErrorMsg(mapFirebaseAuthError(err, t.auth.recoveryFallbackError, lang));
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyRecoveryOtp = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setBusy(true);
    try {
      const phoneCheck = validateInternationalPhone(recoveryDialCode, recoveryTarget, lang);
      const res = await apiRequest<{ message: string }>('/api/auth/recovery/verify', {
        method: 'POST',
        body: JSON.stringify({ target: phoneCheck.e164, otp: otpCode.trim() }),
      });
      setInfoMsg(res.message);
      setOtpSent(false);
      setShowRecovery(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t.auth.invalidCodeError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-dvh w-full bg-[#09090B] text-zinc-100 flex flex-col max-w-md mx-auto px-5 py-6 pt-safe pb-safe">
      <div className="flex items-center justify-between gap-2 mb-6">
        <button
          type="button"
          onClick={onBackToWelcome}
          className="min-h-[44px] min-w-[44px] inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-white"
        >
          <ArrowLeft className="w-5 h-5" />
          <span>{t.common.back}</span>
        </button>

        <div className="flex items-center gap-2.5">
          <div
            role="group"
            aria-label={t.common.languageLabel}
            className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5"
          >
            <Globe className="w-3 h-3 text-zinc-400 ml-1.5 mr-1" />
            {(['en', 'es'] as const).map((code) => (
              <button
                key={code}
                type="button"
                onClick={() => void setLanguage(code)}
                className={`min-h-[28px] px-2 rounded text-[11px] font-semibold uppercase transition-colors ${
                  lang === code ? 'bg-red-600 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                {code}
              </button>
            ))}
          </div>
          <TellTvLogo size="sm" variant="dark" />
        </div>
      </div>

      {(errorMsg || firestoreNotice) && (
        <div className="mb-4 rounded-xl border border-red-500/40 bg-red-950/40 p-3.5 text-sm text-red-200 space-y-2.5">
          <p>{errorMsg || firestoreNotice}</p>
          {firestoreNotice && firebaseUser && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setErrorMsg(null);
                try {
                  await refreshProfile();
                } finally {
                  setBusy(false);
                }
              }}
              className="min-h-[36px] px-3 rounded-lg bg-red-600/80 hover:bg-red-500 text-xs font-semibold text-white"
            >
              {t.auth.retryFirestore}
            </button>
          )}
        </div>
      )}
      {infoMsg && (
        <div className="mb-4 rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-3.5 text-sm text-emerald-200">
          {infoMsg}
        </div>
      )}

      {mode === 'verify_email' && (
        <div className="space-y-4 bg-zinc-900/70 border border-zinc-800 rounded-2xl p-5">
          <div className="flex items-center gap-3">
            <Mail className="w-6 h-6 text-red-500" />
            <h2 className="text-xl font-display font-bold text-white">{t.auth.verifyTitle}</h2>
          </div>
          <p className="text-sm text-zinc-300 leading-relaxed">
            {t.auth.verifyDescPrefix} <strong className="text-white">{firebaseUser?.email}</strong>.{' '}
            {t.auth.verifyDescSuffix}
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={handleVerifyEmailRefresh}
            className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm disabled:opacity-50"
          >
            {t.auth.verifyAlready}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              if (auth.currentUser) {
                setErrorMsg(null);
                try {
                  await sendEmailVerification(auth.currentUser);
                  setInfoMsg(t.auth.verifyResent);
                } catch (err) {
                  setErrorMsg(mapFirebaseAuthError(err, t.auth.verifyResendError, lang));
                }
              }
            }}
            className="w-full min-h-[44px] rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-sm"
          >
            {t.auth.verifyResend}
          </button>
          <div className="pt-2 border-t border-zinc-800 space-y-2">
            <button
              type="button"
              onClick={async () => {
                await logOut();
                onChangeMode('login');
              }}
              className="w-full min-h-[42px] rounded-xl bg-zinc-950 border border-zinc-800 hover:border-zinc-700 text-xs font-medium text-zinc-200"
            >
              {t.auth.signOutGoLogin}
            </button>
            <button
              type="button"
              onClick={async () => {
                await logOut();
                if (onForceWelcome) {
                  onForceWelcome();
                } else {
                  onBackToWelcome();
                }
              }}
              className="w-full min-h-[40px] text-xs text-zinc-400 hover:text-white"
            >
              {t.auth.signOutGoWelcome}
            </button>
            <button
              type="button"
              onClick={onBackToWelcome}
              className="w-full min-h-[38px] text-xs text-zinc-500 hover:text-zinc-300"
            >
              {t.auth.watchWithoutVerify}
            </button>
          </div>
        </div>
      )}

      {mode === 'complete_deletion' && firebaseUser && (
        <div className="space-y-4 bg-zinc-900/70 border border-red-900/60 rounded-2xl p-5">
          <div className="flex items-center gap-3">
            <Trash2 className="w-6 h-6 text-red-500" />
            <h2 className="text-xl font-display font-bold text-white">{t.auth.pendingDeleteTitle}</h2>
          </div>
          <p className="text-sm text-zinc-300 leading-relaxed">
            {t.auth.pendingDeleteDesc}{' '}
            <strong className="text-white">
              {(pendingAccountDeletion?.pendingSystems || ['firebase_auth']).join(', ')}
            </strong>
            .
          </p>
          <div id="telltv-pending-del-recaptcha" />
          {pendingReauthProvider ? (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setBusy(true);
                setErrorMsg(null);
                setInfoMsg(null);
                try {
                  const user = auth.currentUser;
                  if (!user) return;
                  if (pendingReauthProvider === 'phone') {
                    if (!pendingPhoneConfirm) {
                      const ch = await startPhoneReauthChallenge(user, 'telltv-pending-del-recaptcha');
                      setPendingPhoneConfirm(ch.confirmationResult);
                      setInfoMsg(t.auth.smsSentInfo);
                      return;
                    }
                    await confirmPhoneReauthChallenge(user, pendingPhoneConfirm, pendingPhoneOtp);
                  } else {
                    await reauthenticateWithPasswordOrGoogle(
                      user,
                      pendingReauthProvider,
                      pendingReauthPassword,
                    );
                  }
                  const out = await executeSynchronizedAccountDeletion({ user });
                  if (out.kind === 'requires_recent_login') {
                    setErrorMsg(out.error);
                    return;
                  }
                  if (!out.response.fullyDeleted) {
                    setErrorMsg(
                      `${t.auth.pendingStillRemaining} ${out.response.pendingSystems.join(', ')}.`,
                    );
                    return;
                  }
                  await logOut();
                  if (onForceWelcome) onForceWelcome();
                  else onBackToWelcome();
                } catch (err) {
                  setErrorMsg(mapFirebaseAuthError(err, t.auth.couldNotCompleteDeletion, lang));
                } finally {
                  setBusy(false);
                }
              }}
              className="space-y-3"
            >
              {pendingReauthProvider === 'password' && (
                <input
                  type="password"
                  required
                  value={pendingReauthPassword}
                  onChange={(e) => setPendingReauthPassword(e.target.value)}
                  placeholder={t.auth.currentPassConfirmPlaceholder}
                  className="w-full min-h-[44px] rounded-xl bg-zinc-950 border border-zinc-800 px-3.5 text-sm text-white"
                />
              )}
              {pendingReauthProvider === 'phone' && pendingPhoneConfirm && (
                <input
                  type="text"
                  required
                  value={pendingPhoneOtp}
                  onChange={(e) => setPendingPhoneOtp(e.target.value.replace(/\D/g, ''))}
                  placeholder={t.auth.smsCodePlaceholder}
                  className="w-full min-h-[44px] rounded-xl bg-zinc-950 border border-zinc-800 px-3.5 text-center font-mono text-sm text-white"
                />
              )}
              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm disabled:opacity-50"
              >
                {busy
                  ? t.auth.completingDeletion
                  : pendingReauthProvider === 'google.com'
                  ? t.auth.confirmGoogleDelete
                  : pendingReauthProvider === 'phone' && !pendingPhoneConfirm
                  ? t.auth.sendSmsConfirm
                  : t.auth.confirmAndCompleteDelete}
              </button>
            </form>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setErrorMsg(null);
                setInfoMsg(null);
                try {
                  const user = auth.currentUser;
                  if (!user) return;
                  const out = await executeSynchronizedAccountDeletion({ user });
                  if (out.kind === 'requires_recent_login') {
                    setPendingReauthProvider(detectPrimaryAuthProvider(user, out.provider));
                    setErrorMsg(out.error);
                    return;
                  }
                  if (!out.response.fullyDeleted) {
                    setErrorMsg(
                      `${t.auth.pendingStillRemaining} ${out.response.pendingSystems.join(', ')}.`,
                    );
                    return;
                  }
                  await logOut();
                  if (onForceWelcome) onForceWelcome();
                  else onBackToWelcome();
                } catch (err) {
                  setErrorMsg(mapFirebaseAuthError(err, t.auth.couldNotCompleteDeletion, lang));
                } finally {
                  setBusy(false);
                }
              }}
              className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm disabled:opacity-50"
            >
              {busy ? t.common.processing : t.auth.completeDeletionBtn}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              await logOut();
              if (onForceWelcome) onForceWelcome();
              else onBackToWelcome();
            }}
            className="w-full min-h-[42px] rounded-xl bg-zinc-950 border border-zinc-800 text-xs font-medium text-zinc-300 hover:text-white"
          >
            {t.common.signOut}
          </button>
        </div>
      )}

      {mode === 'accept_terms' && (
        <div className="space-y-4 bg-zinc-900/70 border border-zinc-800 rounded-2xl p-5">
          <div className="flex items-center justify-between gap-3 rounded-xl bg-black border border-zinc-800 px-3 py-2.5">
            <TellTvLogo size="sm" variant="dark" />
            <span className="text-[11px] font-mono text-zinc-400">{CURRENT_TERMS_VERSION}</span>
          </div>
          <h2 className="text-xl font-display font-bold text-white">
            {t.auth.termsUpdateTitle} ({CURRENT_TERMS_VERSION})
          </h2>
          {firebaseUser?.email && (
            <p className="text-xs text-zinc-400">
              {t.auth.currentSessionLabel}{' '}
              <span className="text-zinc-200 font-medium">{firebaseUser.email}</span>
            </p>
          )}
          <p className="text-xs text-zinc-400">{t.auth.termsUpdateDesc}</p>
          <div className="h-56 overflow-y-auto rounded-xl bg-zinc-950 border border-zinc-800 p-3 text-xs text-zinc-300 whitespace-pre-line leading-relaxed">
            {terms.content}
          </div>
          <label className="flex items-start gap-3 text-sm text-zinc-200 cursor-pointer">
            <input
              type="checkbox"
              checked={termsAccepted}
              onChange={(e) => setTermsAccepted(e.target.checked)}
              className="mt-1 h-4 w-4 accent-red-600"
            />
            <span>
              {t.auth.acceptTermsVersionPrefix} {CURRENT_TERMS_VERSION}
            </span>
          </label>
          <button
            type="button"
            disabled={!termsAccepted || busy}
            onClick={async () => {
              setBusy(true);
              setErrorMsg(null);
              try {
                await acceptCurrentTerms();
                onAuthenticated();
              } catch (err) {
                setErrorMsg(err instanceof Error ? err.message : t.auth.termsSaveFallbackError);
              } finally {
                setBusy(false);
              }
            }}
            className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm disabled:opacity-40"
          >
            {busy ? t.common.saving : t.auth.continueBtn}
          </button>
          <button
            type="button"
            onClick={async () => {
              await logOut();
              if (onForceWelcome) {
                onForceWelcome();
              } else {
                onBackToWelcome();
              }
            }}
            className="w-full min-h-[40px] text-xs text-zinc-400 hover:text-white"
          >
            {t.auth.signOutSwitchAccount}
          </button>
        </div>
      )}

      {(mode === 'register' || mode === 'complete_profile') && (
        <div className="space-y-5 pb-8">
          <div>
            <h1 className="text-2xl font-display font-bold text-white">
              {mode === 'complete_profile' ? t.auth.completeProfileTitle : t.auth.createUserTitle}
            </h1>
            <p className="text-sm text-zinc-400 mt-1">
              {mode === 'complete_profile' ? t.auth.completeProfileDesc : t.auth.registerEmailDesc}
            </p>
            {mode === 'complete_profile' && firebaseUser?.email && (
              <p className="text-xs text-zinc-300 mt-2 rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-2">
                {t.auth.currentSessionLabel}{' '}
                <span className="font-medium text-white">{firebaseUser.email}</span>
              </p>
            )}
          </div>

          <form
            onSubmit={mode === 'complete_profile' ? handleCompleteProfile : handleScratchRegister}
            className="space-y-4"
          >
            {mode === 'register' && (
              <>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-300">{t.auth.emailLabel}</label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder={t.auth.emailPlaceholder}
                    className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-red-500"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-300">
                    {t.auth.passwordMinLabel}
                  </label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      minLength={6}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={t.auth.passwordChoosePlaceholder}
                      className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 pr-11 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-red-500"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={t.auth.togglePasswordAria}
                      className="absolute right-1 top-1/2 -translate-y-1/2 min-h-[40px] min-w-[40px] flex items-center justify-center text-zinc-400 hover:text-white"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </>
            )}

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-zinc-300">{t.auth.fullNamePrivateLabel}</label>
              <input
                type="text"
                required
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder={t.auth.fullNamePlaceholder}
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-red-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-zinc-300">{t.auth.uniqueUsernameLabel}</label>
              <input
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                placeholder="alex123"
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-red-500 font-mono"
              />
              {usernameStatus.msg && (
                <p
                  className={`text-xs ${
                    usernameStatus.available === true
                      ? 'text-emerald-400'
                      : usernameStatus.available === false
                      ? 'text-red-400'
                      : 'text-zinc-400'
                  }`}
                >
                  {usernameStatus.msg}
                </p>
              )}
            </div>

            <div className="grid grid-cols-5 gap-2.5">
              <div className="col-span-2 space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300">{t.auth.countryCodeLabel}</label>
                <select
                  value={dialCode}
                  onChange={(e) => setDialCode(e.target.value)}
                  className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-2.5 text-sm text-white focus:outline-none focus:border-red-500"
                >
                  {COUNTRY_DIAL_CODES.map((c) => (
                    <option key={`${c.code}-${c.dialCode}`} value={c.dialCode}>
                      {c.dialCode} ({c.code})
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-span-3 space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300">{t.auth.phoneLabel}</label>
                <input
                  type="tel"
                  required
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  placeholder={t.auth.phonePlaceholder}
                  className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-red-500 font-mono"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-zinc-300">{t.auth.locationLabel}</label>
              <input
                type="text"
                required
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder={t.auth.locationPlaceholder}
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-red-500"
              />
            </div>

            <div className="space-y-2 pt-2">
              <div className="flex items-center justify-between gap-2 rounded-xl bg-black border border-zinc-800 px-3 py-2">
                <TellTvLogo size="sm" variant="dark" />
                <span className="text-[11px] font-mono text-zinc-400">{CURRENT_TERMS_VERSION}</span>
              </div>
              <p className="text-xs font-semibold text-zinc-300">
                {terms.title} · {t.auth.termsHeaderSuffix} {CURRENT_TERMS_VERSION}
              </p>
              <div className="h-40 overflow-y-auto rounded-xl bg-zinc-950 border border-zinc-800 p-3 text-xs text-zinc-400 whitespace-pre-line leading-relaxed">
                {terms.content}
              </div>
              <label className="flex items-start gap-3 text-sm text-zinc-200 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={termsAccepted}
                  onChange={(e) => setTermsAccepted(e.target.checked)}
                  className="mt-1 h-4 w-4 accent-red-600"
                />
                <span>{t.auth.acceptTermsCheckbox}</span>
              </label>
            </div>

            <button
              type="submit"
              disabled={busy || !termsAccepted}
              className="w-full min-h-[50px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm disabled:opacity-40 transition-colors"
            >
              {busy ? t.common.processing : t.auth.continueBtn}
            </button>
          </form>

          {mode === 'register' && (
            <>
              <div className="flex items-center gap-3 text-xs text-zinc-500">
                <div className="flex-1 h-px bg-zinc-800" />
                <span>{t.auth.orDivider}</span>
                <div className="flex-1 h-px bg-zinc-800" />
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={handleGoogleContinue}
                className="w-full min-h-[46px] rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 font-semibold text-sm flex items-center justify-center gap-2.5 hover:bg-zinc-800 transition-colors"
              >
                <UserCheck className="w-4 h-4" />
                <span>{t.auth.continueWithGoogle}</span>
              </button>

              <p className="text-center text-sm text-zinc-400">
                {t.auth.alreadyHaveAccount}{' '}
                <button
                  type="button"
                  onClick={() => onChangeMode('login')}
                  className="text-white font-semibold underline-offset-4 hover:underline"
                >
                  {t.common.signIn}
                </button>
              </p>
            </>
          )}

          {mode === 'complete_profile' && (
            <div className="pt-2 border-t border-zinc-800 space-y-2">
              <button
                type="button"
                onClick={async () => {
                  await logOut();
                  onChangeMode('login');
                }}
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 hover:border-zinc-700 text-xs font-semibold text-zinc-200"
              >
                {t.auth.signOutGoLogin}
              </button>
              <button
                type="button"
                onClick={async () => {
                  await logOut();
                  if (onForceWelcome) {
                    onForceWelcome();
                  } else {
                    onBackToWelcome();
                  }
                }}
                className="w-full min-h-[40px] text-xs text-zinc-400 hover:text-white"
              >
                {t.auth.signOutGoWelcome}
              </button>
              <button
                type="button"
                onClick={onBackToWelcome}
                className="w-full min-h-[38px] text-xs text-zinc-500 hover:text-zinc-300"
              >
                {t.auth.exploreWithoutProfile}
              </button>
            </div>
          )}
        </div>
      )}

      {mode === 'login' && !showRecovery && (
        <div className="space-y-5">
          <div>
            <h1 className="text-2xl font-display font-bold text-white">{t.auth.loginTitle}</h1>
            <p className="text-sm text-zinc-400 mt-1">{t.auth.loginSubtitle}</p>
          </div>

          <div className="grid grid-cols-3 gap-1 p-1 bg-zinc-900 rounded-xl border border-zinc-800">
            {[
              { id: 'email', label: t.auth.loginTabEmail },
              { id: 'username', label: t.auth.loginTabUsername },
              { id: 'phone', label: t.auth.loginTabPhone },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setLoginMethod(item.id as 'email' | 'username' | 'phone');
                  setLoginIdentifier('');
                }}
                className={`min-h-[40px] rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                  loginMethod === item.id ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <form onSubmit={handleLoginSubmit} className="space-y-4">
            {loginMethod === 'phone' ? (
              <div className="grid grid-cols-5 gap-2.5">
                <div className="col-span-2">
                  <select
                    value={loginDialCode}
                    onChange={(e) => setLoginDialCode(e.target.value)}
                    className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-2.5 text-sm text-white"
                  >
                    {COUNTRY_DIAL_CODES.map((c) => (
                      <option key={`${c.code}-${c.dialCode}`} value={c.dialCode}>
                        {c.dialCode} ({c.code})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="col-span-3">
                  <input
                    type="tel"
                    required
                    value={loginIdentifier}
                    onChange={(e) => setLoginIdentifier(e.target.value)}
                    placeholder={t.auth.phonePlaceholder}
                    className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white font-mono"
                  />
                </div>
              </div>
            ) : (
              <input
                type={loginMethod === 'email' ? 'email' : 'text'}
                required
                value={loginIdentifier}
                onChange={(e) => setLoginIdentifier(e.target.value)}
                placeholder={
                  loginMethod === 'email' ? t.auth.emailPlaceholder : t.auth.usernamePlaceholder
                }
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
              />
            )}

            <div className="relative">
              <Lock className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type={showPassword ? 'text' : 'password'}
                required
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder={t.auth.passwordPlaceholder}
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 pl-10 pr-11 text-sm text-white"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={t.auth.togglePasswordAria}
                className="absolute right-1 top-1/2 -translate-y-1/2 min-h-[40px] min-w-[40px] flex items-center justify-center text-zinc-400"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setShowRecovery(true);
                  setErrorMsg(null);
                  setInfoMsg(null);
                }}
                className="text-xs text-zinc-400 hover:text-white underline-offset-4 hover:underline min-h-[36px]"
              >
                {t.auth.forgotPassword}
              </button>
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full min-h-[50px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm disabled:opacity-50"
            >
              {busy ? t.auth.validating : t.auth.enterTellTv}
            </button>
          </form>

          <div className="flex items-center gap-3 text-xs text-zinc-500">
            <div className="flex-1 h-px bg-zinc-800" />
            <span>{t.auth.orDivider}</span>
            <div className="flex-1 h-px bg-zinc-800" />
          </div>

          <button
            type="button"
            disabled={busy}
            onClick={handleGoogleContinue}
            className="w-full min-h-[46px] rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-200 font-semibold text-sm flex items-center justify-center gap-2.5 hover:bg-zinc-800 transition-colors"
          >
            <CheckCircle2 className="w-4 h-4" />
            <span>{t.auth.continueWithGoogle}</span>
          </button>

          <p className="text-center text-sm text-zinc-400">
            {t.auth.newToTellTv}{' '}
            <button
              type="button"
              onClick={() => onChangeMode('register')}
              className="text-white font-semibold underline-offset-4 hover:underline"
            >
              {t.auth.createUserLink}
            </button>
          </p>
        </div>
      )}

      {mode === 'login' && showRecovery && (
        <div className="space-y-5">
          <div>
            <h1 className="text-2xl font-display font-bold text-white">{t.auth.recoveryTitle}</h1>
            <p className="text-sm text-zinc-400 mt-1">{t.auth.recoverySubtitle}</p>
          </div>

          <div className="grid grid-cols-2 gap-1 p-1 bg-zinc-900 rounded-xl border border-zinc-800">
            <button
              type="button"
              onClick={() => {
                setRecoveryMethod('email');
                setOtpSent(false);
              }}
              className={`min-h-[40px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 ${
                recoveryMethod === 'email' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
              }`}
            >
              <Mail className="w-3.5 h-3.5" />
              <span>{t.auth.recoveryTabEmail}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setRecoveryMethod('phone');
                setOtpSent(false);
              }}
              className={`min-h-[40px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 ${
                recoveryMethod === 'phone' ? 'bg-zinc-800 text-white' : 'text-zinc-400'
              }`}
            >
              <Phone className="w-3.5 h-3.5" />
              <span>{t.auth.recoveryTabPhone}</span>
            </button>
          </div>

          {!otpSent ? (
            <form onSubmit={handleRecoveryRequest} className="space-y-4">
              {recoveryMethod === 'email' ? (
                <input
                  type="email"
                  required
                  value={recoveryTarget}
                  onChange={(e) => setRecoveryTarget(e.target.value)}
                  placeholder={t.auth.recoveryEmailPlaceholder}
                  className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white"
                />
              ) : (
                <div className="grid grid-cols-5 gap-2.5">
                  <div className="col-span-2">
                    <select
                      value={recoveryDialCode}
                      onChange={(e) => setRecoveryDialCode(e.target.value)}
                      className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-2.5 text-sm text-white"
                    >
                      {COUNTRY_DIAL_CODES.map((c) => (
                        <option key={`${c.code}-${c.dialCode}`} value={c.dialCode}>
                          {c.dialCode} ({c.code})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-span-3">
                    <input
                      type="tel"
                      required
                      value={recoveryTarget}
                      onChange={(e) => setRecoveryTarget(e.target.value)}
                      placeholder={t.auth.phonePlaceholder}
                      className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-sm text-white font-mono"
                    />
                  </div>
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm"
              >
                {busy ? t.auth.sending : t.auth.sendVerification}
              </button>
            </form>
          ) : (
            <form onSubmit={handleVerifyRecoveryOtp} className="space-y-4">
              <input
                type="text"
                required
                maxLength={6}
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ''))}
                placeholder={t.auth.otpPlaceholder}
                className="w-full min-h-[44px] rounded-xl bg-zinc-900 border border-zinc-800 px-3.5 text-center text-lg font-mono tracking-widest text-white"
              />
              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm"
              >
                {t.auth.verifyCodeBtn}
              </button>
            </form>
          )}

          <button
            type="button"
            onClick={() => setShowRecovery(false)}
            className="w-full min-h-[44px] text-sm text-zinc-400 hover:text-white"
          >
            {t.auth.backToSignIn}
          </button>
        </div>
      )}
    </div>
  );
}
