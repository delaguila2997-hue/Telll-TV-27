import {
  EmailAuthProvider,
  RecaptchaVerifier,
  reauthenticateWithCredential,
  reauthenticateWithPhoneNumber,
  reauthenticateWithPopup,
  type ConfirmationResult,
  type User,
} from 'firebase/auth';
import { apiRequest } from './api';
import { auth, googleProvider } from './firebase';

export type ReauthProviderKind = 'password' | 'google.com' | 'phone';

export interface ServerAccountDeletionResponse {
  ok: boolean;
  alreadyDeleted?: boolean;
  uid: string;
  status: 'in_progress' | 'partial_retrying' | 'completed';
  fullyDeleted: boolean;
  pendingSystems: string[];
  steps: Record<string, string>;
  message: string;
}

export type AccountDeletionOutcome =
  | {
      kind: 'requires_recent_login';
      provider: ReauthProviderKind;
      error: string;
    }
  | {
      kind: 'deleted';
      response: ServerAccountDeletionResponse;
    };

export function detectPrimaryAuthProvider(
  user: User,
  hintProvider?: string,
  hintProviderIds?: string[],
): ReauthProviderKind {
  const fromUser = Array.isArray(user.providerData)
    ? user.providerData.map((p) => String(p.providerId || '')).filter(Boolean)
    : [];
  const all = new Set<string>([
    ...fromUser,
    ...(hintProvider ? [hintProvider] : []),
    ...(Array.isArray(hintProviderIds) ? hintProviderIds : []),
  ]);
  if (all.has('google.com')) return 'google.com';
  if (all.has('phone') || (!user.email && Boolean(user.phoneNumber))) return 'phone';
  return 'password';
}

export async function reauthenticateWithPasswordOrGoogle(
  user: User,
  provider: 'password' | 'google.com',
  password?: string,
): Promise<void> {
  if (provider === 'google.com') {
    await reauthenticateWithPopup(user, googleProvider);
    await user.getIdToken(true);
    return;
  }
  if (!user.email) {
    throw new Error('Tu cuenta no tiene un correo vinculado para reautenticar con contraseña.');
  }
  if (!password) {
    throw new Error('Ingresa tu contraseña actual para confirmar la eliminación.');
  }
  const cred = EmailAuthProvider.credential(user.email, password);
  await reauthenticateWithCredential(user, cred);
  await user.getIdToken(true);
}

export async function startPhoneReauthChallenge(
  user: User,
  containerId: string,
): Promise<{ confirmationResult: ConfirmationResult; verifier: RecaptchaVerifier }> {
  if (!user.phoneNumber) {
    throw new Error('Tu cuenta no tiene un número telefónico verificado en Firebase Auth.');
  }
  const verifier = new RecaptchaVerifier(auth, containerId, { size: 'invisible' });
  try {
    const confirmationResult = await reauthenticateWithPhoneNumber(user, user.phoneNumber, verifier);
    return { confirmationResult, verifier };
  } catch (err) {
    verifier.clear();
    throw err;
  }
}

export async function confirmPhoneReauthChallenge(
  user: User,
  confirmationResult: ConfirmationResult,
  otpCode: string,
): Promise<void> {
  const clean = otpCode.trim();
  if (!clean) {
    throw new Error('Ingresa el código SMS de confirmación.');
  }
  await confirmationResult.confirm(clean);
  await user.getIdToken(true);
}

export async function executeSynchronizedAccountDeletion(params: {
  user: User;
  username?: string;
}): Promise<AccountDeletionOutcome> {
  const { user, username } = params;
  await user.getIdToken(true);

  try {
    const response = await apiRequest<ServerAccountDeletionResponse>('/api/account/delete', {
      method: 'DELETE',
      requireAuth: true,
      body: JSON.stringify({
        uid: user.uid,
        ...(username ? { username } : {}),
      }),
    });

    try {
      sessionStorage.removeItem('telltv_pending_registration_v1');
      sessionStorage.removeItem(`telltv_pending_checkout_${user.uid}`);
      sessionStorage.removeItem('telltv_viewer_session_id');
      localStorage.removeItem('telltv_notified_grants_v1');
      localStorage.removeItem('telltv_compressed_export_v1');
      localStorage.removeItem('telltv_p2p_session_shared_v1');
    } catch {
      // Ignore storage errors
    }

    return { kind: 'deleted', response };
  } catch (err) {
    const apiErr = err as Error & {
      status?: number;
      code?: string;
      payload?: { signInProvider?: string; providerIds?: string[] };
    };
    if (apiErr.status === 428 || apiErr.code === 'REQUIRES_RECENT_LOGIN') {
      const provider = detectPrimaryAuthProvider(
        user,
        apiErr.payload?.signInProvider,
        apiErr.payload?.providerIds,
      );
      return {
        kind: 'requires_recent_login',
        provider,
        error:
          apiErr.message ||
          'Por seguridad, confirma nuevamente tu identidad antes de eliminar definitivamente tu cuenta.',
      };
    }
    throw err;
  }
}
