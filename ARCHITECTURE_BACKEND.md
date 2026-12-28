# Arquitectura de Backends y Plan de Operación — Tell TV (`telltv-138e6`)

## 1. Inventario exacto por pantalla (Frontend → Backend actual)

| Pantalla / Módulo | Operaciones y fuentes reales actuales |
| :--- | :--- |
| **Autenticación y Perfil** (`src/context/AuthContext.tsx`, `AuthModal.tsx`, `ProfileView.tsx`, `SettingsModal.tsx`) | Firebase Auth (correo/contraseña, Google, verificación de email) + Cloud Firestore (`users/{uid}`, `users/{uid}/private/info`, `usernames/{username}`, `followers`, `notifications`) + Express (`/api/auth/sync-index`, `/api/auth/check-username/:username`, `/api/auth/login-with-identifier`, `/api/auth/recovery/request`, `/api/auth/recovery/verify`, `/api/account/delete`, `/api/media/upload` para avatar). |
| **En Vivo y Comentarios** (`LiveBroadcastView.tsx`, `BroadcastCommentsPanel.tsx`) | Express (`GET /api/schedule/now`, `GET /api/comments/:videoId`, `POST /api/comments`, `DELETE /api/comments/:commentId`, `POST /api/comments/:commentId/report`, `GET /api/media/:filename`) + espejo secundario en Firestore (`comments`, `comment_reports`) + reproducción directa desde `/api/media/...` o URL firmada de Firebase Storage. |
| **Turnos y Subida de Video** (`TurnosView.tsx`, `VideoUploadModal.tsx`, `src/lib/api.ts`) | Express (`GET /api/schedule/now`, `GET /api/schedule/cycle/:cycleId`, `GET /api/wallet/me`, `POST /api/reservations/create`, `POST /api/reservations/cancel`, `GET /api/videos/check-duplicate`, `POST /api/media/upload/init`, `PUT /api/media/upload/chunk/:uploadId`, `POST /api/media/upload/complete/:uploadId`, `POST /api/videos/submit`, `GET /api/videos/:videoId/status`) + subida primaria a Firebase Storage (`videos/{uid}/{videoId}/{fileName}`) con respaldo resumible en Express + espejo secundario en Firestore (`videos`, `notifications`). |
| **Tokens y Pagos** (`WalletView.tsx`) | Express (`GET /api/payments/config`, `GET /api/wallet/me`, `POST /api/payments/create-checkout`, `POST /api/payments/reconcile`, `POST /api/webhooks/recurrente`). |
| **TELL TV CREATOR (Admin)** (`CreatorApp.tsx`) | Express (`GET /api/creator/overview`, `POST /api/creator/videos/:videoId/review`, `POST /api/creator/tokens/override`, `POST /api/creator/users/:uid/status`, `POST /api/creator/incidents`, `PATCH /api/creator/incidents/:id`, `POST /api/creator/comments/reports/:reportId/resolve`, `POST /api/creator/log-action`) + lectura/espejo en Firestore (`users`, `comment_reports`, `comments`, `videos`, `notifications`) + `deleteObject` en Storage. |

---

## 2. Fuente única de verdad (Sin migrar datos ni activar Blaze)

Para cumplir la regla de **no mantener dos sistemas independientes acreditando tokens o reservando turnos** y **no migrar ni eliminar datos existentes en SQLite**:

1. **Identidad y perfiles públicos**: **Firebase Auth + Cloud Firestore** (`users`, `usernames`, `followers`, `notifications`).
2. **Única fuente autoritativa transaccional activa**: **Servidor Express + SQLite WAL (`.telltv-server/telltv.db`)** para:
   - Saldos de tokens por entorno (`wallets`: `sandbox_balance`, `live_balance`) y libro contable (`token_ledger`).
   - Intenciones de pago y eventos procesados (`payment_intents`, `processed_webhook_events`).
   - Reservas diarias por ciclo (`reservations`).
   - Estado de videos, moderación (`videos`, `moderation_logs`), cola de eliminación en Storage (`video_deletion_queue`, `video_deletion_logs`) y comentarios en vivo (`comments`, `comment_reports`).
3. **Bloqueo anti split-brain en `functions/src/index.ts`**:
   - Las Cloud Functions de escritura (`createRecurrenteCheckout`, `recurrenteWebhook`, `reconcileRecurrentePayment`, `createReservation`, `cancelReservation`, `moderateAndScheduleVideo`) incorporan la bandera `FUNCTIONS_AUTHORITATIVE_MODE` (valor por defecto: `disabled_express_active`).
   - Mientras Express + SQLite sea la fuente de verdad activa, las Cloud Functions **no pueden escribir saldos ni reservas paralelas en Firestore** (responden `503 BACKEND_SPLIT_BRAIN_BLOCKED` o delegan únicamente si se configura `FUNCTIONS_AUTHORITATIVE_MODE=express_bridge` + `EXPRESS_BACKEND_URL`).
   - Solo si en el futuro autorizas la migración de datos y activas `FUNCTIONS_AUTHORITATIVE_MODE=firestore`, pasarían a operar directamente sobre Firestore.

---

## 3. Plan de migración futuro (SQLite → Firestore bajo Firebase Blaze) — NO EJECUTADO

> **Estado:** Documentado únicamente. **No se ha migrado ningún dato ni se ha activado Firebase Blaze.**

1. **Prerrequisitos externos**:
   - Activar plan **Firebase Blaze** en `telltv-138e6`.
   - Configurar secretos en Google Cloud Secret Manager (`RECURRENTE_PUBLIC_KEY`, `RECURRENTE_SECRET_KEY`, `RECURRENTE_WEBHOOK_SECRET`, `GEMINI_API_KEY`).
   - Desplegar `firestore.rules`, `storage.rules` y `functions/`.
2. **Pasos de migración sin pérdida de datos**:
   - Activar ventana de solo lectura breve en Express (`MAINTENANCE_MODE=true`) para evitar escrituras durante la copia.
   - Ejecutar script idempotente que exporte de `.telltv-server/telltv.db` hacia Firestore usando los mismos IDs de documento:
     - `wallets/{uid}` (conservando `sandboxBalance`, `liveBalance`, `totalPurchased`, `totalSpent`, `totalRefunded`).
     - `token_ledger/{id}`, `payment_intents/{id}`, `processed_webhook_events/{eventId}`.
     - `reservations/{reservationId}` + recreación de locks activos en `slots/{cycleId}_seg_{segmentNumber}` y `user_cycle_locks/{uid}_{cycleId}_{segmentType}`.
     - `videos/{videoId}`, `video_deletion_queue/{id}`, `comments/{commentId}`, `comment_reports/{reportId}`, `moderation_logs/{id}`, `activity_logs/{id}`.
   - Validar suma total de saldos (`SUM(live_balance)`, `SUM(sandbox_balance)`) y conteo de registros entre SQLite y Firestore antes de abrir tráfico.
   - Cambiar `src/lib/api.ts` para apuntar a los endpoints de Cloud Functions y establecer `FUNCTIONS_AUTHORITATIVE_MODE=firestore`.
3. **Riesgos**:
   - Desfase de datos si se habilitan Cloud Functions antes de completar la copia o si quedan clientes apuntando a Express.
   - Latencia de arranque en frío (*cold starts*) en Cloud Functions v2 si `minInstances` es `0`.
   - Cuotas y costo de transferencia (*egress*) si los videos temporales de hasta 250 MB se reproducen masivamente desde Firebase Storage.
4. **Archivos afectados en una migración futura**:
   - `src/lib/api.ts`, `src/components/wallet/WalletView.tsx`, `src/components/turnos/TurnosView.tsx`, `src/components/turnos/VideoUploadModal.tsx`, `src/components/broadcast/LiveBroadcastView.tsx`, `src/components/creator/CreatorApp.tsx`, `functions/src/index.ts`.
5. **Costos estimados al migrar**:
   - Plan Blaze obligatorio (pago por uso): Cloud Functions v2 / Cloud Run, Cloud Scheduler (1 job cada 5 min), Secret Manager, Firestore lecturas/escrituras/almacenamiento y Firebase Storage (5 GB gratis; descarga gratuita limitada a ~1 GB/día en Spark / ~$0.12 USD por GB adicional en Blaze).

---

## 4. Política de respaldo en Firebase Storage y Alertas de Costos GCP

### A) Regla de ciclo de vida (*Lifecycle*) de respaldo para Storage (`storage-lifecycle.json`)
Se incluye en el repositorio el archivo `/storage-lifecycle.json` para eliminar automáticamente objetos temporales de más de **1 día** bajo `videos/` y `uploads/` como red de seguridad si un archivo quedara huérfano:
```bash
gcloud storage buckets update gs://telltv-138e6.firebasestorage.app --lifecycle-file=storage-lifecycle.json
```
*(No ejecutado automáticamente porque requiere credenciales administrativas de GCP y autorización del propietario).*

### B) Configuración de Presupuestos y Alertas de Google Cloud Billing
1. En **Google Cloud Console → Billing → Budgets & alerts** del proyecto `telltv-138e6`:
   - Crear presupuesto mensual (por ejemplo US$10 o US$25) con umbrales de alerta al **50 %**, **80 %**, **100 %** y **120 %**.
   - Vincular correo de administrador (`Delaguila2997@gmail.com`).
2. **ADVERTENCIA CRÍTICA — Las alertas de presupuesto NO detienen el gasto:**
   - Una alerta de Billing únicamente envía un correo o notificación Pub/Sub cuando el gasto ya ocurrió.
   - Para **frenar gastos reales** se requieren controles adicionales:
     1. Límites de tasa, cuotas diarias por usuario y deduplicación por hash en la aplicación (implementados en `server.ts`).
     2. `maxInstances` acotado en Cloud Run / Cloud Functions (`maxInstances: 20`, ajustable a menor valor).
     3. Regla *Lifecycle* de 24 horas en el bucket para que ningún video huérfano acumule almacenamiento.
     4. Opcionalmente, conectar el tópico **Pub/Sub** de la alerta de presupuesto a una Cloud Function administrativa que desactive endpoints no esenciales o desvincule la facturación del proyecto al superar un umbral crítico (no activar sin revisar impacto de corte total).

---

## 5. Política de Retención Mínima, Eliminación Sincronizada y Liberación de Identificadores

### A) Períodos de retención propuestos y tratamiento de datos

| Categoría de dato | Sistemas afectados | Acción al cumplirse el plazo / eliminar cuenta | Período de retención | Justificación |
| :--- | :--- | :--- | :--- | :--- |
| Videos temporales y archivos en disco | Firebase Storage (`videos/`, `uploads/`), disco local (`.telltv-server/uploads/`), tabla `videos` | Eliminación física + verificación obligatoria `objectExists === false` | **0–10 s** tras fin de emisión, cancelación o rechazo | Privacidad, almacenamiento mínimo y regla efímera de Tell TV |
| Fragmentos `.part` y sesiones de subida | Disco local (`partials/`), tabla `upload_sessions` | Eliminación física en disco + purga de fila | **6 horas** tras última actividad (`0 s` al borrar cuenta) | Evitar acumulación por subidas interrumpidas |
| Sesiones temporales y OTP de recuperación | `recovery_otps`, `sessionStorage` cliente (`telltv_pending_checkout_*`, `PENDING_REG_KEY`), IndexedDB Firebase Auth | Borrado inmediato en servidor y cliente | **24 horas** desde expiración (`0 s` al borrar cuenta) | Seguridad de credenciales temporales |
| Identificadores de cuenta y perfiles (`users`, `private/info`, `usernames`, `auth_index`, `followers`, `notifications`) | Firebase Auth, Cloud Firestore, SQLite (`auth_index`) | Eliminación dura de Auth, Firestore (`users/{uid}`, `private`, `followers`, `usernames/{u}`, `notifications`) y `auth_index` en SQLite; liberación inmediata de `@username`, correo y teléfono | **Inmediata (0 s)** al eliminar o cambiar identificador (con reintentos persistentes si algún sistema falla) | Liberar identificadores y evitar recuperación accidental o perfiles fantasma |
| Reservas vencidas sin pago / canceladas | SQLite `reservations`, Firestore `reservations`, `slots`, `user_cycle_locks` | Purga de `slots`/`locks` a las **48 h**; purga de reservas vencidas sin cargo a los **30 días**; anonimización inmediata (`anon_<hash>`) al borrar cuenta | **30 días** (operativa) / **0 s PII** al eliminar cuenta | Mantener integridad de programación sin guardar historial personal innecesario |
| Comentarios y reportes | SQLite `comments`, `comment_reports`, Firestore `comments` | Eliminación física / anonimización del autor al eliminar la cuenta | **Inmediata (0 s PII)** al eliminar cuenta | Evitar referencias personales huérfanas |
| Logs técnicos y de actividad operativa (`activity_logs`, `video_deletion_logs`) | SQLite | Purga automática automática de eventos operativos no financieros | **90 días** (`activity_logs` personales purgados al borrar cuenta) | Depuración operativa reciente sin acumular historial |
| Deduplicación de webhooks (`processed_webhook_events`) | SQLite, Firestore | Purga automática sin PII | **180 días** | Prevención de ataques *replay* en pasarela de pagos |
| Registros financieros, tokens y moderación legal (`wallets`, `token_ledger`, `payment_intents`, `moderation_logs`, `incidents`) | SQLite (SSOT), Firestore (si aplica) | **Conservación obligatoria con anonimización**: se reemplaza `email` por `redacted_<hash>@deleted.local`, se eliminan `username`/`fullName`/`phone`/`location`/`photoUrl`, se conserva la referencia económica ligada al `uid` antiguo (tombstone en `deleted_accounts` impide cualquier reutilización del `uid`) | **5 años (1,825 días)** (cumplimiento contable, fiscal, antifraude y contracargos) | Obligación legal y auditoría sin exponer datos personales ni restaurar saldos en cuentas nuevas |

### B) Prevención de reaparición de datos eliminados (Anti-Resurrección)
1. **Tombstone persistente (`deleted_accounts`)**: Registra el `uid` eliminado junto con el estado de propagación por sistema (`sqlite`, `localMedia`, `storage`, `firestore`, `firebaseAuth`).
2. **Bloqueo de resincronización**: Cualquier petición tardía (`POST /api/auth/sync-index`, `GET /api/wallet/me`, `POST /api/reservations/create`) con un `uid` presente en `deleted_accounts` es rechazada (`HTTP 410`) para impedir que un caché local o `store.json` recree el perfil eliminado.
3. **Nuevo registro con mismo correo/teléfono/usuario**: Al eliminarse el usuario en Firebase Authentication, un nuevo registro genera un **`uid` completamente nuevo** en Firebase Auth. Como los registros económicos históricos quedaron anonimizados bajo el `uid` antiguo (nunca consultados por correo), la persona obtiene una cuenta nueva con `0 tokens`, `0 turnos` y `0 videos`.
4. **Cachés y copias locales**:
   - Cliente: `SettingsModal` limpia `sessionStorage` (`telltv_pending_checkout_*`, `PENDING_REG_KEY`), cierra sesión y borra la credencial de IndexedDB de Firebase Auth.
   - Servidor: Al migrar un `store.json` legado se omiten los `uid` en `deleted_accounts`, y cuando se ejecuta una eliminación de cuenta se depuran sus registros del archivo legado si existe. En copias de seguridad externas (por ejemplo snapshots SQLite del servidor), los `uid` eliminados mantienen su marca en `deleted_accounts` y se ejecutan purgas/reconciliaciones idempotentes al arrancar el servidor.

