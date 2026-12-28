import type { Language } from './i18n';

export const CURRENT_TUTORIAL_VERSION = 1;

export type TutorialStatus = 'pending' | 'completed' | 'skipped';
export type TutorialTourId = 'turnos' | 'live' | 'profile';

export interface UserTutorialState {
  version: number;
  status: TutorialStatus;
  completedTours: TutorialTourId[];
  updatedAt?: string;
}

export interface TutorialStepDef {
  id: string;
  tourId: TutorialTourId;
  tab: TutorialTourId;
  selector: string;
  fallbackSelector?: string;
  title: Record<Language, string>;
  body: Record<Language, string>;
}

export const ALL_TUTORIAL_TOURS: readonly TutorialTourId[] = ['turnos', 'live', 'profile'];

export function shouldShowTutorial(
  state: UserTutorialState | null | undefined,
  currentVersion: number = CURRENT_TUTORIAL_VERSION,
): boolean {
  if (!state) return true;
  if (state.version < currentVersion) return true;
  if (state.status === 'completed' || state.status === 'skipped') return false;
  return state.status === 'pending';
}

export function normalizeTutorialState(raw: unknown): UserTutorialState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const versionNum = Number(obj.version);
  const version = Number.isFinite(versionNum) && versionNum >= 0 ? Math.floor(versionNum) : 0;
  const rawStatus = String(obj.status || 'pending');
  const status: TutorialStatus =
    rawStatus === 'completed' || rawStatus === 'skipped' || rawStatus === 'pending'
      ? rawStatus
      : 'pending';
  const rawTours = Array.isArray(obj.completedTours) ? obj.completedTours : [];
  const completedTours = Array.from(
    new Set(
      rawTours.filter(
        (t): t is TutorialTourId => t === 'turnos' || t === 'live' || t === 'profile',
      ),
    ),
  );
  return {
    version,
    status,
    completedTours,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : undefined,
  };
}

export const TUTORIAL_STEPS: readonly TutorialStepDef[] = [
  // TOUR 1: TURNOS / SLOTS
  {
    id: 'turnos-nav',
    tourId: 'turnos',
    tab: 'turnos',
    selector: '[data-tour="turnos-slots-list"]',
    fallbackSelector: '[data-tour="nav-turnos"]',
    title: {
      en: '1. Reserve your slot',
      es: '1. Reserva tu turno',
    },
    body: {
      en: 'Pick any available 1-minute slot from the daily schedule. Tap Reserve to save it to your account.',
      es: 'Elige cualquier turno disponible de 1 minuto en la programación diaria. Pulsa Reservar para guardarlo en tu cuenta.',
    },
  },
  {
    id: 'turnos-reserve',
    tourId: 'turnos',
    tab: 'turnos',
    selector: '[data-tour="turnos-reserve-btn"]',
    fallbackSelector: '[data-tour="turnos-slots-list"]',
    title: {
      en: 'Save your reservation',
      es: 'Guarda tu reserva',
    },
    body: {
      en: 'Confirm the Reserve button on your chosen time. Once saved, that slot belongs to you for broadcast.',
      es: 'Pulsa el botón Reservar en el horario que prefieras. Al guardarse, ese turno queda asignado a tu cuenta.',
    },
  },
  {
    id: 'turnos-my-reservations',
    tourId: 'turnos',
    tab: 'turnos',
    selector: '[data-tour="turnos-my-reservations"]',
    fallbackSelector: '[data-tour="turnos-slots-list"]',
    title: {
      en: 'Where your saved slot appears',
      es: 'Dónde aparece tu reserva',
    },
    body: {
      en: 'Your saved reservation appears here. Only the next 6 consecutive turns unlock uploading automatically—up to 6 at the same time.',
      es: 'Tu reserva guardada aparece aquí. Los siguientes 6 turnos consecutivos se habilitan automáticamente para subir video.',
    },
  },
  {
    id: 'turnos-upload',
    tourId: 'turnos',
    tab: 'turnos',
    selector: '[data-tour="turnos-upload-btn"]',
    fallbackSelector: '[data-tour="turnos-my-reservations"]',
    title: {
      en: 'Upload rules: size & duration',
      es: 'Límites para subir video',
    },
    body: {
      en: 'When unlocked, tap Upload video to choose from your gallery and confirm. Maximum file size: 40 MB. Maximum duration: 60 seconds.',
      es: 'Cuando esté habilitado, pulsa Subir video para elegirlo de tu galería y confirmar. Tamaño máximo: 40 MB. Duración máxima: 60 segundos.',
    },
  },

  // TOUR 2: LIVE / TELEVISIÓN
  {
    id: 'live-stage',
    tourId: 'live',
    tab: 'live',
    selector: '[data-tour="live-stage"]',
    fallbackSelector: '[data-tour="nav-live"]',
    title: {
      en: '2. Tell TV Live',
      es: '2. En vivo en Tell TV',
    },
    body: {
      en: "You'll be able to watch your videos here very soon! For now, enjoy the live stream on TikTok.",
      es: '¡Muy pronto podrás ver tus videos aquí! Por ahora disfruta del en vivo en TikTok.',
    },
  },

  // TOUR 3: PROFILE / PERFIL (Do NOT walk through settings items!)
  {
    id: 'profile-view',
    tourId: 'profile',
    tab: 'profile',
    selector: '[data-tour="profile-card"]',
    fallbackSelector: '[data-tour="nav-profile"]',
    title: {
      en: '3. Your Profile',
      es: '3. Tu Perfil',
    },
    body: {
      en: 'Here you can see your profile photo, username, and bio.',
      es: 'Aquí ves tu foto de perfil, tu nombre de usuario y tu biografía.',
    },
  },
  {
    id: 'profile-photo',
    tourId: 'profile',
    tab: 'profile',
    selector: '[data-tour="profile-avatar"]',
    fallbackSelector: '[data-tour="profile-card"]',
    title: {
      en: 'Profile photo',
      es: 'Foto de perfil',
    },
    body: {
      en: 'Tap your photo or camera icon to update the picture shown next to your name.',
      es: 'Toca tu foto o el ícono de cámara para cambiar la imagen que aparece junto a tu nombre.',
    },
  },
  {
    id: 'profile-bio',
    tourId: 'profile',
    tab: 'profile',
    selector: '[data-tour="profile-bio-edit"]',
    fallbackSelector: '[data-tour="profile-card"]',
    title: {
      en: 'Edit your bio',
      es: 'Edita tu biografía',
    },
    body: {
      en: 'Write a short bio here and save it so viewers know more about your channel.',
      es: 'Escribe aquí una breve biografía y guárdala para que te conozcan mejor.',
    },
  },
  {
    id: 'profile-settings',
    tourId: 'profile',
    tab: 'profile',
    selector: '[data-tour="profile-settings-btn"]',
    fallbackSelector: '[data-tour="profile-card"]',
    title: {
      en: 'Settings icon',
      es: 'Ícono de Ajustes',
    },
    body: {
      en: 'This gear icon opens your account settings whenever you need them. You are all set!',
      es: 'Este ícono de engrane abre tus ajustes cuando los necesites. ¡Todo listo!',
    },
  },
];
