import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  GoogleAuthProvider,
  onIdTokenChanged,
  signInWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import { FirebaseAuthentication } from '@capacitor-firebase/authentication';
import { isNativeAndroid } from '../lib/android/capacitorBridge';
import {
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { auth, db, googleProvider } from '../lib/firebase';
import {
  isFirestoreNetworkError,
  isFirestorePermissionError,
  OperationType,
  reportFirestoreDiagnostic,
} from '../lib/firestoreErrors';
import { apiRequest } from '../lib/api';
import { CURRENT_TERMS_VERSION } from '../shared/terms';
import {
  CURRENT_TUTORIAL_VERSION,
  normalizeTutorialState,
  type TutorialStatus,
  type TutorialTourId,
  type UserTutorialState,
} from '../shared/tutorial';
import { normalizeLanguage, type Language } from '../shared/i18n';
import { useLanguage } from './LanguageContext';
import type { PrivateUserInfo, PublicUserProfile } from '../types/telltv';

const AUTHORIZED_CREATOR_EMAILS = new Set([
  'delaguila2997@gmail.com',
  'josedelmm97@gmail.com',
]);

export interface CompleteRegistrationPayload {
  fullName: string;
  username: string;
  phoneCountryCode: string;
  phoneNumber: string;
  phoneE164: string;
  location: string;
  termsAccepted: boolean;
}

export interface PendingAccountDeletionInfo {
  status: string;
  pendingSystems: string[];
}

interface ServerMeProfile {
  uid: string;
  username: string;
  channelName: string;
  email: string;
  phoneE164?: string;
  fullName?: string;
  location?: string;
  bio?: string;
  language?: Language;
  photoUrl?: string;
  photoStorageStatus?: PublicUserProfile['photoStorageStatus'];
  photoBucket?: string | null;
  followersCount?: number;
  status: 'active' | 'suspended' | 'deleted';
  updatedAt?: string;
}

function isUserIdentityVerified(user: User | null): boolean {
  if (!user) return false;
  if (user.emailVerified) return true;
  if (user.phoneNumber) return true;
  return Array.isArray(user.providerData) && user.providerData.some((p) => p.providerId === 'phone');
}

function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timed out`) as Error & { code?: string };
      err.code = 'timeout';
      reject(err);
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

interface AuthContextValue {
  authReady: boolean;
  firebaseUser: User | null;
  publicProfile: PublicUserProfile | null;
  privateInfo: PrivateUserInfo | null;
  tutorialState: UserTutorialState | null;
  tutorialReady: boolean;
  isAdmin: boolean;
  pendingAccountDeletion: PendingAccountDeletionInfo | null;
  needsEmailVerification: boolean;
  needsProfileCompletion: boolean;
  needsTermsAcceptance: boolean;
  loadingProfile: boolean;
  firestoreNotice: string | null;
  clearFirestoreNotice: () => void;
  refreshProfile: () => Promise<void>;
  saveTutorialState: (update: {
    status: TutorialStatus;
    completedTours: TutorialTourId[];
    version?: number;
  }) => Promise<void>;
  signInGoogle: () => Promise<void>;
  signInEmail: (email: string, password: string) => Promise<void>;
  logOut: () => Promise<void>;
  completeRegistrationProfile: (payload: CompleteRegistrationPayload) => Promise<void>;
  acceptCurrentTerms: () => Promise<void>;
  updateBioExplicit: (bio: string) => Promise<string>;
  updatePhotoExplicit: (photoUrl: string, photoStoragePath?: string, clearPhoto?: boolean) => Promise<string>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const { lang, hydrateUserLanguage } = useLanguage();
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [publicProfile, setPublicProfile] = useState<PublicUserProfile | null>(null);
  const [privateInfo, setPrivateInfo] = useState<PrivateUserInfo | null>(null);
  const [tutorialState, setTutorialState] = useState<UserTutorialState | null>(null);
  const [tutorialReady, setTutorialReady] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [pendingAccountDeletion, setPendingAccountDeletion] = useState<PendingAccountDeletionInfo | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [firestoreNotice, setFirestoreNotice] = useState<string | null>(null);

  const langRef = useRef<Language>(lang);
  langRef.current = lang;
  const loadSeqRef = useRef(0);
  const lastLoadedUidRef = useRef<string | null>(null);
  const inFlightRef = useRef<{ uid: string; promise: Promise<void> } | null>(null);

  const clearFirestoreNotice = useCallback(() => {
    setFirestoreNotice(null);
  }, []);

  const loadUserRecords = useCallback(
    async (user: User | null, options?: { force?: boolean; silent?: boolean }) => {
      if (!user) {
        loadSeqRef.current += 1;
        lastLoadedUidRef.current = null;
        inFlightRef.current = null;
        setPublicProfile(null);
        setPrivateInfo(null);
        setTutorialState(null);
        setTutorialReady(false);
        setIsAdmin(false);
        setPendingAccountDeletion(null);
        setFirestoreNotice(null);
        setLoadingProfile(false);
        return;
      }

      const force = Boolean(options?.force);
      const silent = Boolean(options?.silent);

      // Deduplicate concurrent loads for the same UID (e.g., rapid token refreshes)
      if (!force && inFlightRef.current && inFlightRef.current.uid === user.uid) {
        return inFlightRef.current.promise;
      }

      const exclusiveAdminFlag =
        Boolean(user.emailVerified) &&
        AUTHORIZED_CREATOR_EMAILS.has(user.email?.trim().toLowerCase() || '');
      setIsAdmin(exclusiveAdminFlag);

      const seq = ++loadSeqRef.current;
      const isCurrent = () => loadSeqRef.current === seq;

      if (!silent || lastLoadedUidRef.current !== user.uid) {
        setLoadingProfile(true);
      }
      setFirestoreNotice(null);
      const isEs = langRef.current === 'es';
      const verified = isUserIdentityVerified(user);

      const run = async () => {
        try {
          // Run pending-deletion and server profile checks in parallel with strict timeouts
          const [pendingSettled, meSettled] = await Promise.allSettled([
            apiRequest<{
              ok: boolean;
              pending: boolean;
              status: string;
              pendingSystems?: string[];
            }>('/api/account/pending-deletion', { requireAuth: true, timeoutMs: 10_000, retries: 1 }),
            verified
              ? apiRequest<{
                  ok?: boolean;
                  language?: Language;
                  profile?: ServerMeProfile | null;
                  tutorialState?: UserTutorialState | null;
                }>('/api/profile/me', { requireAuth: true, timeoutMs: 10_000, retries: 1 })
              : Promise.resolve(null),
          ]);

          if (!isCurrent()) return;

          if (pendingSettled.status === 'fulfilled') {
            const pendingRes = pendingSettled.value;
            if (pendingRes.pending) {
              setPendingAccountDeletion({
                status: pendingRes.status,
                pendingSystems: Array.isArray(pendingRes.pendingSystems) ? pendingRes.pendingSystems : [],
              });
              setPublicProfile(null);
              setPrivateInfo(null);
              setTutorialState(null);
              setTutorialReady(false);
              return;
            }
            if (pendingRes.status === 'completed') {
              setPendingAccountDeletion(null);
              setPublicProfile(null);
              setPrivateInfo(null);
              setTutorialState(null);
              setTutorialReady(false);
              setFirestoreNotice(
                isEs
                  ? 'Esta cuenta ya fue eliminada definitivamente.'
                  : 'This account has already been permanently deleted.',
              );
              await signOut(auth).catch(() => {});
              return;
            }
            setPendingAccountDeletion(null);
          } else {
            console.warn('[TELLTV-AUTH] pending-deletion check failed', {
              reason:
                pendingSettled.reason instanceof Error
                  ? pendingSettled.reason.message
                  : String(pendingSettled.reason),
            });
            setPendingAccountDeletion(null);
          }

          if (!verified) {
            setPublicProfile(null);
            setPrivateInfo(null);
            setTutorialState(null);
            setTutorialReady(false);
            setFirestoreNotice(null);
            return;
          }

          let serverMe: ServerMeProfile | null = null;
          let serverProfileReachable = false;
          if (meSettled.status === 'fulfilled' && meSettled.value) {
            serverProfileReachable = true;
            const meRes = meSettled.value;
            if (meRes.profile) {
              serverMe = meRes.profile;
              if (meRes.profile.language === 'en' || meRes.profile.language === 'es') {
                hydrateUserLanguage(meRes.profile.language);
              } else if (meRes.language === 'en' || meRes.language === 'es') {
                hydrateUserLanguage(meRes.language);
              }
            } else if (meRes.language === 'en' || meRes.language === 'es') {
              hydrateUserLanguage(meRes.language);
            }
            setTutorialState(normalizeTutorialState(meRes.tutorialState));
            setTutorialReady(true);
          } else if (meSettled.status === 'rejected') {
            console.warn('[TELLTV-AUTH] /api/profile/me failed', {
              reason:
                meSettled.reason instanceof Error
                  ? meSettled.reason.message
                  : String(meSettled.reason),
            });
            setTutorialReady(false);
          }

          const pubRef = doc(db, 'users', user.uid);
          const privRef = doc(db, 'users', user.uid, 'private', 'info');

          let pubSnap;
          try {
            pubSnap = await withBoundedTimeout(getDoc(pubRef), 7_000, 'Firestore profile read');
          } catch (err) {
            if (!isCurrent()) return;
            reportFirestoreDiagnostic(err, OperationType.GET, `users/${user.uid}`);
            if (serverMe && serverMe.status !== 'deleted') {
              lastLoadedUidRef.current = user.uid;
              setPublicProfile({
                uid: serverMe.uid,
                username: serverMe.username,
                channelName: serverMe.channelName,
                bio: serverMe.bio || '',
                photoUrl: serverMe.photoUrl || '',
                photoStorageStatus: serverMe.photoStorageStatus,
                photoBucket: serverMe.photoBucket ?? null,
                followersCount: Number(serverMe.followersCount || 0),
                location: serverMe.location || '',
                termsAcceptedVersion: CURRENT_TERMS_VERSION,
                status: serverMe.status,
              });
              setPrivateInfo({
                uid: serverMe.uid,
                fullName: serverMe.fullName || '',
                email: serverMe.email || user.email || '',
                phoneCountryCode: '',
                phoneNumber: '',
                phoneE164: serverMe.phoneE164 || '',
                location: serverMe.location || '',
                notificationsEnabled: true,
                privacyPublicProfile: true,
                termsAcceptedVersion: CURRENT_TERMS_VERSION,
              });
              return;
            }
            if (!serverProfileReachable) {
              setFirestoreNotice(
                isEs
                  ? 'No se pudo cargar tu perfil por un problema de conexión. Intenta nuevamente.'
                  : 'Could not load your profile due to a connection issue. Please try again.',
              );
            } else if (isFirestoreNetworkError(err)) {
              setFirestoreNotice(
                isEs
                  ? 'No se pudo conectar con la base de datos en este momento. Verifica tu red e intenta recargar.'
                  : 'Could not connect right now. Check your network and try reloading.',
              );
            } else if (isFirestorePermissionError(err)) {
              setFirestoreNotice(
                isEs
                  ? 'No se pudo leer tu perfil en este momento. Intenta recargar.'
                  : 'Could not read your profile right now. Please try reloading.',
              );
            } else {
              setFirestoreNotice(
                isEs
                  ? 'Error consultando tu perfil. Intenta nuevamente.'
                  : 'Error loading your profile. Please try again.',
              );
            }
            // Keep existing profile on transient silent refresh failures instead of kicking the user out
            if (!silent || lastLoadedUidRef.current !== user.uid) {
              setPublicProfile(null);
              setPrivateInfo(null);
            }
            return;
          }

          if (!isCurrent()) return;

          if (pubSnap.exists()) {
            const rawPub = pubSnap.data() as Partial<PublicUserProfile>;
            if (rawPub.status === 'deleted') {
              setPublicProfile(null);
              setPrivateInfo(null);
              setTutorialState(null);
              setTutorialReady(false);
              setFirestoreNotice(
                isEs
                  ? 'Esta cuenta fue eliminada. Regístrate nuevamente si deseas crear una cuenta nueva.'
                  : 'This account was deleted. Register again if you wish to create a new account.',
              );
              await signOut(auth).catch(() => {});
              return;
            }

            const mergedBio =
              typeof serverMe?.bio === 'string' && serverMe.bio.length > 0
                ? serverMe.bio
                : typeof rawPub.bio === 'string'
                ? rawPub.bio
                : '';
            const mergedPhotoUrl =
              typeof serverMe?.photoUrl === 'string' && serverMe.photoUrl.length > 0
                ? serverMe.photoUrl
                : typeof rawPub.photoUrl === 'string'
                ? rawPub.photoUrl
                : '';

            const pubData: PublicUserProfile = {
              uid: String(rawPub.uid || user.uid),
              username: String(rawPub.username || serverMe?.username || ''),
              channelName: String(
                rawPub.channelName ||
                  serverMe?.channelName ||
                  (rawPub.username ? `channel${rawPub.username}` : ''),
              ),
              bio: mergedBio,
              photoUrl: mergedPhotoUrl,
              photoStorageStatus: serverMe?.photoStorageStatus,
              photoBucket: serverMe?.photoBucket ?? null,
              followersCount: Math.max(
                Number(rawPub.followersCount || 0),
                Number(serverMe?.followersCount || 0),
              ),
              location: String(rawPub.location || serverMe?.location || ''),
              termsAcceptedVersion: String(rawPub.termsAcceptedVersion || CURRENT_TERMS_VERSION),
              status: (rawPub.status as PublicUserProfile['status']) || 'active',
              createdAt: rawPub.createdAt,
              updatedAt: rawPub.updatedAt,
            };
            lastLoadedUidRef.current = user.uid;
            setPublicProfile(pubData);

            // Non-blocking self-heal for missing Firestore fields
            const patchFirestore: Record<string, unknown> = {};
            if (mergedBio && mergedBio !== (rawPub.bio || '')) {
              patchFirestore.bio = mergedBio;
            }
            if (mergedPhotoUrl && mergedPhotoUrl !== (rawPub.photoUrl || '')) {
              patchFirestore.photoUrl = mergedPhotoUrl;
            }
            if (Object.keys(patchFirestore).length > 0) {
              patchFirestore.updatedAt = serverTimestamp();
              void updateDoc(pubRef, patchFirestore).catch(() => {});
            }

            const handleSyncResult = (syncErr: unknown) => {
              if (syncErr instanceof Error && syncErr.message.includes('eliminada')) {
                setPublicProfile(null);
                setPrivateInfo(null);
                void signOut(auth).catch(() => {});
              }
            };

            try {
              const privSnap = await withBoundedTimeout(
                getDoc(privRef),
                6_000,
                'Firestore private info read',
              );
              if (!isCurrent()) return;
              if (privSnap.exists()) {
                const privData = privSnap.data() as PrivateUserInfo;
                setPrivateInfo(privData);
                if (isUserIdentityVerified(user) && pubData.status === 'active' && pubData.username) {
                  void apiRequest('/api/auth/sync-index', {
                    method: 'POST',
                    requireAuth: true,
                    timeoutMs: 10_000,
                    retries: 0,
                    body: JSON.stringify({
                      username: pubData.username,
                      phoneE164: privData.phoneE164 || undefined,
                      fullName: privData.fullName,
                      location: pubData.location,
                      ...(pubData.photoUrl ? { photoUrl: pubData.photoUrl } : {}),
                      ...(typeof rawPub.bio === 'string' && !serverMe?.bio && rawPub.bio
                        ? { bio: rawPub.bio }
                        : {}),
                    }),
                  }).catch(handleSyncResult);
                }
              } else {
                setPrivateInfo(null);
                if (isUserIdentityVerified(user) && pubData.status === 'active' && pubData.username) {
                  void apiRequest('/api/auth/sync-index', {
                    method: 'POST',
                    requireAuth: true,
                    timeoutMs: 10_000,
                    retries: 0,
                    body: JSON.stringify({
                      username: pubData.username,
                      location: pubData.location,
                      ...(pubData.photoUrl ? { photoUrl: pubData.photoUrl } : {}),
                      ...(typeof rawPub.bio === 'string' && !serverMe?.bio && rawPub.bio
                        ? { bio: rawPub.bio }
                        : {}),
                    }),
                  }).catch(handleSyncResult);
                }
              }
            } catch (err) {
              reportFirestoreDiagnostic(err, OperationType.GET, `users/${user.uid}/private/info`);
              if (!silent) setPrivateInfo(null);
            }
          } else if (serverMe && serverMe.status !== 'deleted') {
            lastLoadedUidRef.current = user.uid;
            setPublicProfile({
              uid: serverMe.uid,
              username: serverMe.username,
              channelName: serverMe.channelName,
              bio: serverMe.bio || '',
              photoUrl: serverMe.photoUrl || '',
              photoStorageStatus: serverMe.photoStorageStatus,
              photoBucket: serverMe.photoBucket ?? null,
              followersCount: Number(serverMe.followersCount || 0),
              location: serverMe.location || '',
              termsAcceptedVersion: CURRENT_TERMS_VERSION,
              status: serverMe.status,
            });
            setPrivateInfo({
              uid: serverMe.uid,
              fullName: serverMe.fullName || '',
              email: serverMe.email || user.email || '',
              phoneCountryCode: '',
              phoneNumber: '',
              phoneE164: serverMe.phoneE164 || '',
              location: serverMe.location || '',
              notificationsEnabled: true,
              privacyPublicProfile: true,
              termsAcceptedVersion: CURRENT_TERMS_VERSION,
            });
          } else {
            lastLoadedUidRef.current = user.uid;
            setPublicProfile(null);
            setPrivateInfo(null);
          }
        } finally {
          if (inFlightRef.current?.uid === user.uid) {
            inFlightRef.current = null;
          }
          if (isCurrent()) {
            setLoadingProfile(false);
          }
        }
      };

      const promise = run();
      inFlightRef.current = { uid: user.uid, promise };
      return promise;
    },
    [hydrateUserLanguage],
  );

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;

    void auth.authStateReady().then(() => {
      if (!active) return;
      unsubscribe = onIdTokenChanged(auth, (user) => {
        if (!active) return;
        setFirebaseUser(user);
        setAuthReady(true);
        const alreadyLoadedSameUser = Boolean(user && lastLoadedUidRef.current === user.uid);
        void loadUserRecords(user, { silent: alreadyLoadedSameUser });
      });
    });

    return () => {
      active = false;
      if (unsubscribe) unsubscribe();
    };
  }, [loadUserRecords]);

  const refreshProfile = useCallback(async () => {
    await auth.authStateReady();
    if (auth.currentUser) {
      await auth.currentUser.reload();
      await auth.currentUser.getIdToken(true);
      setFirebaseUser(auth.currentUser);
      await loadUserRecords(auth.currentUser, { force: true });
    }
  }, [loadUserRecords]);

  const saveTutorialState = useCallback(
    async (update: {
      status: TutorialStatus;
      completedTours: TutorialTourId[];
      version?: number;
    }) => {
      const version = update.version ?? CURRENT_TUTORIAL_VERSION;
      const optimistic: UserTutorialState = {
        version,
        status: update.status,
        completedTours: Array.from(new Set(update.completedTours)),
        updatedAt: new Date().toISOString(),
      };
      setTutorialState(optimistic);
      setTutorialReady(true);
      if (!auth.currentUser) return;
      try {
        const res = await apiRequest<{ ok: boolean; tutorialState?: UserTutorialState }>(
          '/api/profile/tutorial',
          {
            method: 'PUT',
            requireAuth: true,
            timeoutMs: 10_000,
            retries: 0,
            body: JSON.stringify({
              version,
              status: update.status,
              completedTours: optimistic.completedTours,
            }),
          },
        );
        const normalized = normalizeTutorialState(res?.tutorialState);
        if (normalized) {
          setTutorialState(normalized);
        }
      } catch (err) {
        console.warn('[TELLTV-AUTH] failed to persist tutorial state', {
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    },
    [],
  );

  const signInGoogle = useCallback(async () => {
    if (isNativeAndroid()) {
      // Google account selection runs in Android's native Credential Manager,
      // then the returned Google ID token signs into the existing Firebase JS Auth
      // instance used by Firestore, Storage and the Tell TV API.
      let result;
      try {
        result = await FirebaseAuthentication.signInWithGoogle({
          // Use Android Credential Manager (the supported current Google sign-in flow).
          // Keep native Firebase auth skipped so the returned ID token is exchanged
          // by the existing Firebase JavaScript Auth instance below.
          skipNativeAuth: true,
          useCredentialManager: true,
        });
      } catch (err) {
        const detail = err && typeof err === 'object' ? err as Record<string, unknown> : {};
        console.error('[TELLTV-GOOGLE-AUTH] native Google sign-in failed', {
          code: typeof detail.code === 'string' ? detail.code : 'unknown',
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }

      const idToken = result.credential?.idToken;
      if (!idToken) {
        console.error('[TELLTV-GOOGLE-AUTH] native sign-in returned no ID token', {
          hasCredential: Boolean(result.credential),
        });
        throw new Error('Google Sign-In did not return an ID token. Check the Android Firebase configuration and SHA-1 certificate.');
      }

      try {
        const credential = GoogleAuthProvider.credential(idToken);
        await signInWithCredential(auth, credential);
      } catch (err) {
        const detail = err && typeof err === 'object' ? err as Record<string, unknown> : {};
        console.error('[TELLTV-GOOGLE-AUTH] Firebase credential sign-in failed', {
          code: typeof detail.code === 'string' ? detail.code : 'unknown',
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      return;
    }

    // Keep the existing browser flow unchanged.
    await signInWithPopup(auth, googleProvider);
  }, []);

  const signInEmail = useCallback(async (email: string, password: string) => {
    await signInWithEmailAndPassword(auth, email.trim(), password);
  }, []);

  const logOut = useCallback(async () => {
    const uid = auth.currentUser?.uid;
    try {
      sessionStorage.removeItem('telltv_pending_registration_v1');
      sessionStorage.removeItem('telltv_viewer_session_id');
      if (uid) {
        sessionStorage.removeItem(`telltv_pending_checkout_${uid}`);
      }
      localStorage.removeItem('telltv_notified_grants_v1');
      localStorage.removeItem('telltv_compressed_export_v1');
      localStorage.removeItem('telltv_p2p_session_shared_v1');
    } catch {
      // Ignore storage access errors
    }
    await signOut(auth);
    setPublicProfile(null);
    setPrivateInfo(null);
    setIsAdmin(false);
    setPendingAccountDeletion(null);
    setFirestoreNotice(null);
  }, []);

  const completeRegistrationProfile = useCallback(
    async (payload: CompleteRegistrationPayload) => {
      const isEs = lang === 'es';
      await auth.authStateReady();
      const current = auth.currentUser;
      if (!current) {
        throw new Error(
          isEs
            ? 'No hay sesión activa en Firebase Auth. Inicia sesión antes de guardar.'
            : 'No active Firebase Auth session. Please sign in before saving.',
        );
      }

      await current.reload();
      await current.getIdToken(true);

      const user = auth.currentUser;
      if (!user) {
        throw new Error(
          isEs ? 'La sesión expiró. Vuelve a iniciar sesión.' : 'Session expired. Please sign in again.',
        );
      }
      const uid = user.uid;

      if (!isUserIdentityVerified(user)) {
        throw new Error(
          isEs
            ? 'Debes verificar tu correo electrónico antes de finalizar el registro.'
            : 'Please verify your email address before finishing registration.',
        );
      }
      if (!payload.termsAccepted) {
        throw new Error(
          isEs
            ? 'Debes aceptar los Términos y Condiciones para continuar.'
            : 'You must accept the Terms & Conditions to continue.',
        );
      }
      if (uid === 'test_user') {
        throw new Error(
          isEs ? 'El identificador test_user está reservado.' : 'The identifier test_user is reserved.',
        );
      }

      const cleanUsername = payload.username.trim().toLowerCase();
      if (!/^[a-z0-9_]{3,30}$/.test(cleanUsername)) {
        throw new Error(
          isEs
            ? 'Nombre de usuario inválido (usa 3-30 letras minúsculas, números o guión bajo).'
            : 'Invalid username (use 3-30 lowercase letters, numbers, or underscores).',
        );
      }
      const channelName = `channel${cleanUsername}`;

      const availability = await apiRequest<{ available: boolean; reason?: string }>(
        `/api/auth/check-username/${encodeURIComponent(cleanUsername)}`,
        { requireAuth: true },
      );
      if (!availability.available) {
        throw new Error(
          availability.reason || (isEs ? 'Ese nombre de usuario no está disponible.' : 'Username unavailable.'),
        );
      }

      const usernameRef = doc(db, 'usernames', cleanUsername);
      try {
        const existingHandle = await getDoc(usernameRef);
        if (existingHandle.exists() && existingHandle.data()?.uid !== uid) {
          throw new Error(isEs ? 'Ese nombre de usuario ya está en uso.' : 'That username is already in use.');
        }
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message.includes('ya está en uso') || err.message.includes('already in use'))
        ) {
          throw err;
        }
        reportFirestoreDiagnostic(err, OperationType.GET, `usernames/${cleanUsername}`);
        if (isFirestorePermissionError(err)) {
          throw new Error(
            isEs
              ? 'Firestore bloqueó la consulta de disponibilidad en usernames/.'
              : 'Firestore blocked checking username availability in usernames/.',
          );
        }
        throw new Error(
          isEs
            ? 'No se pudo conectar con Firestore para validar el nombre de usuario.'
            : 'Could not connect to Firestore to validate username.',
        );
      }

      const selectedLang = normalizeLanguage(lang);
      await apiRequest('/api/auth/sync-index', {
        method: 'POST',
        requireAuth: true,
        body: JSON.stringify({
          username: cleanUsername,
          phoneE164: payload.phoneE164 || undefined,
          fullName: payload.fullName.trim(),
          location: payload.location.trim(),
          language: selectedLang,
          ...(user.photoURL ? { photoUrl: user.photoURL } : {}),
        }),
      });

      const userRef = doc(db, 'users', uid);
      const privRef = doc(db, 'users', uid, 'private', 'info');
      let existingUserSnap;
      try {
        existingUserSnap = await getDoc(userRef);
      } catch (err) {
        reportFirestoreDiagnostic(err, OperationType.GET, `users/${uid}`);
        if (isFirestorePermissionError(err)) {
          throw new Error(
            isEs
              ? `Firestore bloqueó la lectura de users/${uid}.`
              : `Firestore blocked reading users/${uid}.`,
          );
        }
        throw new Error(
          isEs ? 'No se pudo verificar tu perfil en Firestore.' : 'Could not verify your profile in Firestore.',
        );
      }

      try {
        if (existingUserSnap.exists()) {
          await updateDoc(userRef, {
            uid,
            username: cleanUsername,
            channelName,
            termsAcceptedVersion: CURRENT_TERMS_VERSION,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(userRef, {
            uid,
            username: cleanUsername,
            channelName,
            bio: '',
            photoUrl: user.photoURL || '',
            followersCount: 0,
            termsAcceptedVersion: CURRENT_TERMS_VERSION,
            status: 'active',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      } catch (err) {
        reportFirestoreDiagnostic(err, OperationType.WRITE, `users/${uid}`);
        if (isFirestorePermissionError(err)) {
          throw new Error(
            isEs
              ? `Firestore bloqueó el guardado del perfil en users/${uid}.`
              : `Firestore blocked saving your profile at users/${uid}.`,
          );
        }
        throw new Error(
          isEs
            ? 'No se pudo guardar tu perfil en Firestore. Reintenta en unos segundos.'
            : 'Could not save your profile in Firestore. Please retry shortly.',
        );
      }

      try {
        await setDoc(usernameRef, {
          uid,
          username: cleanUsername,
          channelName,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        reportFirestoreDiagnostic(err, OperationType.WRITE, `usernames/${cleanUsername}`);
        if (isFirestorePermissionError(err)) {
          throw new Error(
            isEs
              ? `Firestore bloqueó el registro en usernames/${cleanUsername}.`
              : `Firestore blocked registering usernames/${cleanUsername}.`,
          );
        }
        throw new Error(
          isEs ? 'No se pudo registrar el nombre de usuario.' : 'Could not register username.',
        );
      }

      try {
        await setDoc(privRef, {
          uid,
          email: user.email || '',
          phoneCountryCode: payload.phoneCountryCode,
          phoneNumber: payload.phoneNumber,
          phoneE164: payload.phoneE164,
          notificationsEnabled: true,
          privacyPublicProfile: true,
          termsAcceptedVersion: CURRENT_TERMS_VERSION,
          termsAcceptedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        reportFirestoreDiagnostic(err, OperationType.WRITE, `users/${uid}/private/info`);
        if (isFirestorePermissionError(err)) {
          setFirestoreNotice(
            isEs
              ? `Tu perfil en users/${uid} se guardó, pero Firestore bloqueó users/${uid}/private/info.`
              : `Your profile at users/${uid} was saved, but Firestore blocked users/${uid}/private/info.`,
          );
        }
      }

      await loadUserRecords(user);
    },
    [lang, loadUserRecords],
  );

  const acceptCurrentTerms = useCallback(async () => {
    const isEs = lang === 'es';
    await auth.authStateReady();
    const user = auth.currentUser;
    if (!user || !publicProfile) return;
    await user.getIdToken(true);

    try {
      await updateDoc(doc(db, 'users', user.uid), {
        termsAcceptedVersion: CURRENT_TERMS_VERSION,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      reportFirestoreDiagnostic(err, OperationType.UPDATE, `users/${user.uid}`);
      if (isFirestorePermissionError(err)) {
        throw new Error(
          isEs
            ? `Firestore bloqueó la actualización de términos en users/${user.uid}.`
            : `Firestore blocked updating terms at users/${user.uid}.`,
        );
      }
      throw new Error(
        isEs ? 'No se pudieron guardar los términos aceptados. Reintenta.' : 'Could not save accepted terms. Retry.',
      );
    }

    if (privateInfo) {
      try {
        await updateDoc(doc(db, 'users', user.uid, 'private', 'info'), {
          termsAcceptedVersion: CURRENT_TERMS_VERSION,
          termsAcceptedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        reportFirestoreDiagnostic(err, OperationType.UPDATE, `users/${user.uid}/private/info`);
      }
    }

    await loadUserRecords(user);
  }, [lang, loadUserRecords, privateInfo, publicProfile]);

  const updateBioExplicit = useCallback(
    async (bio: string): Promise<string> => {
      await auth.authStateReady();
      const user = auth.currentUser;
      if (!user) {
        throw new Error(lang === 'es' ? 'Inicia sesión para guardar tu biografía.' : 'Sign in to save your biography.');
      }

      const trimmed = bio.trim().slice(0, 300);
      // Persist authoritatively on backend SQLite first so it always survives reloads & devices
      const res = await apiRequest<{ ok: boolean; bio: string }>('/api/profile/bio', {
        method: 'PATCH',
        requireAuth: true,
        body: JSON.stringify({ bio: trimmed }),
      });

      const savedBio = typeof res?.bio === 'string' ? res.bio : trimmed;
      try {
        await updateDoc(doc(db, 'users', user.uid), {
          bio: savedBio,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        reportFirestoreDiagnostic(err, OperationType.UPDATE, `users/${user.uid}`);
      }

      setPublicProfile((prev) => (prev ? { ...prev, bio: savedBio } : prev));
      return savedBio;
    },
    [lang],
  );

  const updatePhotoExplicit = useCallback(
    async (photoUrl: string, photoStoragePath?: string, clearPhoto = false): Promise<string> => {
      await auth.authStateReady();
      const user = auth.currentUser;
      if (!user || !publicProfile) {
        throw new Error(lang === 'es' ? 'Inicia sesión para actualizar tu foto.' : 'Sign in to update your photo.');
      }

      const res = await apiRequest<{
        ok: boolean;
        photoUrl: string;
        photoStoragePath?: string | null;
        photoBucket?: string | null;
      }>('/api/profile/photo', {
        method: 'PATCH',
        requireAuth: true,
        body: JSON.stringify({
          photoUrl: clearPhoto ? '' : photoUrl,
          ...(photoStoragePath ? { photoStoragePath } : {}),
          ...(clearPhoto ? { clearPhoto: true } : {}),
        }),
      });

      const savedPhotoUrl = typeof res?.photoUrl === 'string' ? res.photoUrl : clearPhoto ? '' : photoUrl;
      const nextStatus: PublicUserProfile['photoStorageStatus'] = clearPhoto
        ? 'none'
        : res?.photoStoragePath && res.photoStoragePath.startsWith('avatars/')
        ? 'supabase_verified'
        : savedPhotoUrl.startsWith('/api/media/')
        ? 'local_fallback'
        : savedPhotoUrl
        ? 'external_oauth'
        : 'none';

      try {
        await updateDoc(doc(db, 'users', user.uid), {
          photoUrl: savedPhotoUrl,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        reportFirestoreDiagnostic(err, OperationType.UPDATE, `users/${user.uid}`);
      }

      setPublicProfile((prev) =>
        prev
          ? {
              ...prev,
              photoUrl: savedPhotoUrl,
              photoStorageStatus: nextStatus,
              photoBucket: res?.photoBucket ?? prev.photoBucket ?? null,
            }
          : prev,
      );
      return savedPhotoUrl;
    },
    [lang, publicProfile],
  );

  const identityVerified = isUserIdentityVerified(firebaseUser);
  const needsEmailVerification = Boolean(
    firebaseUser && !pendingAccountDeletion && !identityVerified,
  );
  const needsProfileCompletion = Boolean(
    firebaseUser && !pendingAccountDeletion && identityVerified && !loadingProfile && !publicProfile,
  );
  const needsTermsAcceptance = Boolean(
    firebaseUser &&
      !pendingAccountDeletion &&
      identityVerified &&
      publicProfile &&
      publicProfile.termsAcceptedVersion !== CURRENT_TERMS_VERSION,
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      authReady,
      firebaseUser,
      publicProfile,
      privateInfo,
      tutorialState,
      tutorialReady,
      isAdmin,
      pendingAccountDeletion,
      needsEmailVerification,
      needsProfileCompletion,
      needsTermsAcceptance,
      loadingProfile,
      firestoreNotice,
      clearFirestoreNotice,
      refreshProfile,
      saveTutorialState,
      signInGoogle,
      signInEmail,
      logOut,
      completeRegistrationProfile,
      acceptCurrentTerms,
      updateBioExplicit,
      updatePhotoExplicit,
    }),
    [
      authReady,
      firebaseUser,
      publicProfile,
      privateInfo,
      tutorialState,
      tutorialReady,
      isAdmin,
      pendingAccountDeletion,
      needsEmailVerification,
      needsProfileCompletion,
      needsTermsAcceptance,
      loadingProfile,
      firestoreNotice,
      clearFirestoreNotice,
      refreshProfile,
      saveTutorialState,
      signInGoogle,
      signInEmail,
      logOut,
      completeRegistrationProfile,
      acceptCurrentTerms,
      updateBioExplicit,
      updatePhotoExplicit,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider.');
  return ctx;
}
