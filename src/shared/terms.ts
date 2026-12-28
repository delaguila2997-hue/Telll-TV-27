import type { Language } from './i18n';

export const CURRENT_TERMS_VERSION = '2026.2';

export interface TermsContent {
  version: string;
  title: string;
  publishedAt: string;
  content: string;
}

export const TELL_TV_TERMS_BY_LANG: Record<Language, TermsContent> = {
  en: {
    version: CURRENT_TERMS_VERSION,
    title: 'TELL TV Terms and Conditions of Use',
    publishedAt: '2026-12-11T00:00:00Z',
    content: `1. NATURE OF THE SERVICE
TELL TV is a global digital television channel featuring a single shared, internationally synchronized broadcast schedule. Every viewer watches the same content during each slot's assigned air window.

2. ACCOUNTS, IDENTITY, AND PUBLIC CHANNEL
When creating an account, you must provide accurate information. Your full name is a private profile detail separate from your unique username. Your public channel handle is automatically generated from your username in the format channel + username. You are responsible for keeping your credentials confidential.

3. BROADCAST SCHEDULE AND SLOT RULES (1,437 1-MINUTE SLOTS)
Each daily broadcast cycle comprises 1,437 continuous slots of exactly 1 minute each (1,437 minutes daily), running from 12:03 PM to 12:00 PM the following day on the synchronized broadcast clock, with a 3-minute closing and transition window between 12:00 PM and 12:03 PM featuring the Top-3 most-liked creators of the cycle.
• Each standard user may reserve up to one (1) available 1-minute slot within the current daily cycle.
• Programming is strictly private: users cannot view occupied slots or upcoming videos uploaded by other creators prior to live broadcast.

4. VIDEO UPLOADS AND INTELLECTUAL PROPERTY
Videos must be uploaded from your device within the maximum duration of 1 minute (60 seconds). For now, you can only upload videos up to 40 MB. Tell TV does not automatically compress or reduce the quality of your uploaded video. Uploading illegal, violent, sexually explicit, harassing, hateful, fraudulent, or copyright-infringing content is strictly prohibited.

5. PRIVACY, FILE RETENTION, AND ACCOUNT DELETION
Scheduled videos air exclusively during their assigned broadcast window and are permanently and automatically deleted once broadcast concludes. Likes and aggregated daily rankings remain safely preserved for the cycle close podium. You may request permanent account deletion at any time in Settings, removing your personal details, profile, credentials, and associated media files across TELL TV systems.

6. CHANGES TO THESE TERMS
TELL TV may publish updated versions of these terms. When an update requires explicit acceptance, you will be asked to review and accept it before continuing to reserve or broadcast.`,
  },
  es: {
    version: CURRENT_TERMS_VERSION,
    title: 'Términos y Condiciones de Uso de TELL TV',
    publishedAt: '2026-12-11T00:00:00Z',
    content: `1. NATURALEZA DEL SERVICIO
TELL TV es un canal mundial de televisión digital con una única programación compartida y sincronizada internacionalmente. Todos los espectadores visualizan el mismo contenido en el horario asignado a cada turno.

2. CUENTAS, IDENTIDAD Y CANAL PÚBLICO
Al crear una cuenta, el usuario debe proporcionar información veraz. El nombre completo es un dato de perfil privado y distinto del nombre de usuario único. A partir del nombre de usuario se genera automáticamente el identificador público del canal bajo el formato channel + nombre_de_usuario. El usuario es responsable de la confidencialidad de sus credenciales.

3. PROGRAMACIÓN Y REGLAS DE TURNOS (1,437 TURNOS DE 1 MINUTO)
Cada ciclo diario comprende 1,437 turnos continuos de exactamente 1 minuto cada uno (1,437 minutos diarios), desde las 12:03 p. m. hasta las 12:00 p. m. del día siguiente en el reloj sincronizado de emisión, con una ventana de transición y cierre de 3 minutos entre las 12:00 p. m. y las 12:03 p. m. que muestra el podio Top-3 de creadores con más me gusta del ciclo.
• Cada usuario estándar puede reservar como máximo un (1) turno disponible de 1 minuto dentro del ciclo diario activo del día actual.
• La programación es estrictamente privada: los usuarios no pueden consultar turnos ocupados ni el contenido futuro de otros usuarios antes de su transmisión en vivo.

4. SUBIDA DE VIDEOS Y PROPIEDAD INTELECTUAL
Los videos deben cargarse desde tu dispositivo y respetar la duración máxima de 1 minuto (60 segundos). Por ahora, solo puedes subir videos de hasta 40 MB. Tell TV no comprime ni reduce automáticamente la calidad original del video. Queda estrictamente prohibido subir contenido ilegal, violento, sexualmente explícito, de acoso, discurso de odio, fraude o que infrinja derechos de autor.

5. PRIVACIDAD, CONSERVACIÓN DE ARCHIVOS Y ELIMINACIÓN DE CUENTA
Los videos programados se transmiten únicamente en su horario asignado y se eliminan de forma automática y definitiva al finalizar la emisión. Los conteos de me gusta y rankings diarios se conservan de forma segura para el cierre del ciclo. El usuario puede solicitar la eliminación definitiva de su cuenta desde la sección de Configuración, eliminándose sus datos personales, perfil, credenciales y archivos de video asociados en los sistemas de TELL TV.

6. MODIFICACIONES A LOS TÉRMINOS
TELL TV podrá publicar nuevas versiones de estos términos. Cuando una actualización requiera aceptación expresa, se solicitará nuevamente antes de continuar utilizando las funciones de emisión y reserva.`,
  },
};

export function getTellTvTerms(lang: Language): TermsContent {
  return TELL_TV_TERMS_BY_LANG[lang === 'es' ? 'es' : 'en'];
}

export const TELL_TV_TERMS = TELL_TV_TERMS_BY_LANG.en;
