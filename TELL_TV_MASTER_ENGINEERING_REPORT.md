# TELL TV — INFORME TÉCNICO MAESTRO DE INVESTIGACIÓN, REINGENIERÍA, OPTIMIZACIÓN E INTEGRACIÓN ANDROID

Fecha: `2026-12-19`  
Respaldo previo: `/tmp/telltv_backup_master/` (copias exactas de `server.ts`, `server-db.ts`, `server-p2p.ts`, `server-hls.ts`, `server-storage.ts`, `package.json`, `vite.config.ts`, `tsconfig.json`).

---

## 1. Diagnóstico técnico inicial (Fase 1)

| Categoría | Hallazgo real verificado en código |
|---|---|
| **Inventario del repositorio** | `audit_repo.py` (excluyendo `node_modules`, `.git`, `dist`, `android`, `.telltv-server`): `109` archivos totales, `61` de código, `0` archivos de 0 bytes, `0` importaciones rotas, `0` módulos faltantes. `1` módulo intencionalmente desconectado: `src/components/wallet/WalletView.tsx` (pagos/tokens deshabilitados). |
| **Regla horaria 1,437 vs 1,440** | `src/shared/schedule.ts` fija el ciclo diario en **12:03:00 p. m. → 12:00:00 p. m. (+1 día)** hora de Guatemala (`UTC-6`, sin horario de verano) = `1,437` turnos de `60s`, más una ventana de cierre/transición de `180s` (`3 min`, `12:00:00–12:03:00`) para podio Top-3 y limpieza. `1,437 + 3 = 1,440` minutos exactos. **No es un error.** |
| **Problemas confirmados (corregidos en esta misión)** | 1. La cola de autorización tenía ventana fija de `5` turnos en lugar de `6`.<br>2. **Bug crítico detectado por pruebas E2E**: `server.ts` actualizaba `upload_sessions.status = 'completed'` pero **nunca marcaba `transfer_verified = 1`** ni invocaba `syncAndBroadcastUploadQueue()`, retrasando la liberación del cupo de subida hasta el envío de `/api/videos/submit` o expiración por inactividad.<br>3. Al corregir `transfer_verified = 1`, `/api/videos/submit` bloqueaba con `423` a un usuario cuya transferencia ya había sido verificada y rotada al siguiente turno. Se corrigió habilitando `allowVerifiedCompletedUpload: true` exclusivamente en `/api/videos/submit`.<br>4. El backend aceptaba hasta `2 GB` en bruto y ejecutaba transcodificación FFmpeg automática obligatoria dentro de `/api/media/upload/complete` y `/api/media/prepare/compress`.<br>5. `server-db.ts:3522` escribía el JSON heredado directamente con `fs.writeFileSync` (convertido a escritura atómica temporal + `fsync` + `rename`). |
| **Riesgos y compatibilidad detectados** | 1. `@capacitor/cli@8.x` exige `Node >= 24.0.0`, mientras el entorno ejecuta `Node v22.24.0` → fijado a **Capacitor 7 LTS** (`@capacitor/core@7.6.11`, `@capacitor/cli@7.6.11`, `@capacitor/android@7.6.11`, `@capacitor/app@7.1.2`).<br>2. `@capacitor/cli@7.6.11` falla al parsear `capacitor.config.ts` bajo **TypeScript 7.0.2** (`Cannot read properties of undefined (reading 'CommonJS')`) → resuelto con `capacitor.config.json`.<br>3. El contenedor **no tiene JDK/Gradle/Android SDK** (`java`, `javac`, `gradle`, `sdkmanager`, `adb` ausentes), por lo que **no se ha compilado un APK/AAB aquí**. |
| **Dependencias preservadas** | `express`, `firebase`, `firebase-admin`, `@supabase/supabase-js`, `ws`, `tus-js-client`, `ffmpeg-static`/`ffprobe-static` (conservados para `ffprobe` y modo reversible `ALLOW_SERVER_VIDEO_TRANSCODE=true`). |

---

## 2. Laboratorio independiente en Python (`tools/telltv_research/`)

Todos los resultados reales están guardados en `tools/telltv_research/results/*.json` (reproducibles con `python3`).

### 2.1 Cola secuencial de 6 turnos (`queue_research/simulate_queue.py`)
*Resultados verificados (deterministas + fuzzing de 500 operaciones aleatorias)*:
- **1,437 + 3 = 1,440 minutos**: `exact_match = true`.
- **Inicio en turno 1**: ventana inicial `[1, 2, 3, 4, 5, 6]`; al completar `1` → `[2, 3, 4, 5, 6, 7]`; al completar `2` → `[3, 4, 5, 6, 7, 8]`; al completar `3` → `[4, 5, 6, 7, 8, 9]`.
- **Inicio en turno 400** *(nota aritmética transparente)*: una ventana de **exactamente 6 turnos** comenzando en `400` es `[400, 401, 402, 403, 404, 405]` (el enunciado mencionó "400 al 406" que son 7 números, pero también indicó "Finaliza 400: se habilita 406", confirmando `k = 6`). Al finalizar `400` → `[401..406]`; `401` → `[402..407]`; `402` → `[403..408]`.
- **Frontera final del día (`1433..1437`)**: probada sin desbordamiento; al avanzar a `1438` la ventana queda vacía `[]`.
- **Reinicio del servidor**: serialización/deserialización idéntica `[10, 12, 15, 18, 20, 22]`.
- **Huecos y excepción del creador**: reserva de admin en turno `5` no consume ventana; autorización pública asignada a `[10, 50, 100, 120, 200, 300]`.
- **Fuzzing de 500 operaciones**: `137` autorizaciones emitidas, **`0` duplicados**, **`0` violaciones** de ventana `<= 6`.

### 2.2 Optimización progresiva a ≤ 40 MiB con FFmpeg/FFprobe real (`video_optimization/experiment_40mb.py`)
*Muestra controlada*: clip sintético `10s`, `1080×1920`, `30 fps`, `testsrc2` + tono `440 Hz` (`12.69 MiB` / `10.15 Mbps`, proyectado a `72.62 MiB` en `60s`).  
*Fórmula*: `total_bps = (target_bytes * 8) / duration_s`, `video_bps = total_bps - audio_bps - overhead_bps`.

| Pasada | Res. / FPS | Bitrate video objetivo | Proyección 60s | ≤ 40 MiB | PSNR (dB) | SSIM | Tiempo CPU 10s (60s est.) |
|---|---|---:|---:|:---:|---:|---:|---:|
| `pass1_1080p_30fps_38.5mb_eq` | 1080×1920 / 30 | 5,098.3 kbps | **36.91 MiB** | Sí | **42.69** | **0.9934** | 7.33 s (44.0 s) |
| `pass2_720p_30fps_38.5mb_eq` | 720×1280 / 30 | 5,044.5 kbps | **36.47 MiB** | Sí | **50.00** | **0.9984** | 5.08 s (30.5 s) |
| `pass3_540p_24fps_safety` | 540×960 / 24 | 4,428.1 kbps | **31.35 MiB** | Sí | 33.74* | 0.9912 | 3.24 s (19.5 s) |
| `alt_720p_30fps_8mb_low_egress` | 720×1280 / 30 | 977.7 kbps | **7.53 MiB** | Sí | 41.61 | 0.9908 | 4.40 s (26.4 s) |

*\*PSNR de `pass3` (24 fps) comparado contra referencia 30 fps incluye penalización temporal por duplicación de fotogramas. Limitación honesta: los tiempos corresponden a CPU x86_64 del servidor, no a teléfonos Android ARM; metraje real con grano/movimiento puede variar ±10–15% en ABR 1-pasada.*

### 2.3 Integridad de subidas (`upload_integrity/simulate_uploads.py`)
Los **8/8 escenarios** pasaron: archivo válido, rechazo de 0 bytes, rechazo de archivo incompleto, rechazo de SHA-256 corrupto, detección de interrupción a mitad, reintento exacto desde offset, confirmación de existencia/tamaño posterior a escritura y recuperación tras reinicio simulado.

### 2.4 Almacenamiento y Egress (`storage_analysis/analyze_storage.py`)
Supuesto de ciclo lleno (`1,437` turnos/día × `30` días, retención activa `1.25` días):

| Perfil promedio/video | Subida diaria | Almacenamiento pico (1.25d) | Egress/mes (1 lectura HTTP/turno) | Egress/mes (100 espectadores HTTP) | ¿Cabe en Supabase Free (1 GB / 5 GB egress)? |
|---|---:|---:|---:|---:|:---:|
| `5 MiB` | 7.02 GB | 8.77 GB | 210.50 GB | 20.56 TB | **No** |
| `8 MiB` | 11.23 GB | 14.03 GB | 336.80 GB | 32.89 TB | **No** |
| `40 MiB` | 56.13 GB | 70.17 GB | **1,683.98 GB** | **164.45 TB** | **No** |

*Conclusión económica real*: subir el techo a `40 MiB` es seguro en CPU del servidor cuando se elimina la transcodificación automática, pero multiplica por **5×–8×** el egress/almacenamiento si los usuarios realmente suben cerca de `40 MiB`. Conviene mantener `40 MiB` como **techo máximo aceptado** y recomendar clips optimizados (`5–8 MiB`) en la experiencia de usuario.

### 2.5 Simulación de red y escalabilidad (`network_simulation/simulate_networks.py`)
*Simulación teórica — NO prueba de carga real*:

| Arquitectura (8 MiB/min) | 100 espectadores | 1,000 espectadores | 10,000 espectadores | 100,000 espectadores |
|---|---:|---:|---:|---:|
| HTTP directo (0% P2P) | 111.9 Mbps (46.9 GB/h) | 1.12 Gbps (468.8 GB/h) | 11.18 Gbps (4.69 TB/h) | 111.85 Gbps (46.88 TB/h) |
| Híbrido conservador (45% P2P) | 61.5 Mbps (25.8 GB/h) | 615.2 Mbps (257.8 GB/h) | 6.15 Gbps (2.58 TB/h) | 61.52 Gbps (25.78 TB/h) |
| Híbrido optimista (75% P2P) | 28.0 Mbps (11.7 GB/h) | 279.6 Mbps (117.2 GB/h) | 2.80 Gbps (1.17 TB/h) | 27.96 Gbps (11.72 TB/h) |
| P2P puro teórico (100% P2P) | 0 origen (falla sin seed/NAT) | 0 origen | 0 origen | 0 origen |

*Cuello de botella*: un solo proceso Node.js/SQLite puede coordinar señalización WebSocket de forma cómoda hasta aprox. `5,000–10,000` pares simultáneos. Para `50,000–100,000` usuarios concurrentes se requeriría sharding horizontal + Pub/Sub y una capa de distribución/CDN fuera del nivel gratuito.

### 2.6 Compatibilidad Android y motores locales (`android_compatibility/check_android_env.py`)
- **Passthrough directo (`≤ 40 MiB`)**: 0 MB extra, 0 RAM extra, universal.
- **`MediaRecorder + Canvas` nativo (implementado en `src/lib/media/localVideoOptimizer.ts`)**: 0 MB extra de bundle, ~40 MB RAM, no rompe popups de Firebase Auth (sin COOP/COEP). Limitación: velocidad `1×` en tiempo real y soporte H.264 MP4 variable según versión de WebView.
- **`FFmpeg.wasm`**: **RECHAZADO por defecto** (`~31 MB` de bundle, `~512 MB` RAM, riesgo de OOM en teléfonos de 2–4 GB y conflicto de `SharedArrayBuffer`/COOP/COEP con Firebase OAuth popup).
- **Siguiente paso nativo recomendado**: plugin Capacitor con `Android Media3 Transformer / MediaCodec` (hardware ASIC) cuando se compile en Android Studio.

---

## 3. Cambios implementados y archivos modificados

| Archivo | Cambio realizado |
|---|---|
| `server-db.ts` | Ventana por defecto `5 → 6` en `reconcileUploadQueueGrants`; escritura atómica (`tmp + fsync + rename`) en limpieza heredada de JSON (`:3525`). |
| `server.ts` | `UPLOAD_QUEUE_WINDOW_SIZE` (defecto `6`); `ALLOW_SERVER_VIDEO_TRANSCODE` (defecto `false`, reversible); `MAX_CLIENT_OPTIMIZED_VIDEO_BYTES = 40 MiB`; rechazo `413` (`> 40 MiB`) y `400` (`0 bytes`) en `/api/media/upload/init`, `/sign-direct` y `/prepare/init`; `/api/media/prepare/compress` responde `410 SERVER_COMPRESSION_DISABLED`; bypass total de FFmpeg transcode en `/api/media/upload/complete` (`strategy = 'client_direct'`); fix real `transfer_verified = 1` + `syncAndBroadcastUploadQueue()` al completar subida; `allowVerifiedCompletedUpload: true` exclusivo para `/api/videos/submit`. |
| `src/lib/media/localVideoOptimizer.ts` | Nuevo módulo cliente: análisis local sin red, passthrough directo `≤ 40 MiB`, fórmula exacta de bitrate (`38.5 MiB`), 3 intentos progresivos (`1080p/30 → 720p/30 → 540p/24`) y diagnóstico honesto si el dispositivo no puede optimizar. |
| `src/components/turnos/VideoUploadModal.tsx` | Techo unificado a `40 MiB`, passthrough automático para `≤ 40 MiB`, llamada local a `optimizeVideoLocallyIfNeeded()` en lugar del compresor del servidor, soporte de guardado local desde `blob:`. |
| `src/shared/i18n.ts` y `src/components/turnos/TurnosView.tsx` | Textos EN/ES y fallbacks actualizados de `5` a `6` turnos concurrentes. |
| `capacitor.config.json` | `appId: "com.delaguilacorp.telltv"`, `appName: "Tell TV"`, `webDir: "dist"`, `androidScheme: "https"`. |
| `src/lib/android/capacitorBridge.ts` y `src/App.tsx` | Puente seguro (no-op en web) para botón Atrás físico y reanudación del ciclo de vida en Android. |
| `android/` + `package.json` | Proyecto Android nativo generado y sincronizado con Capacitor 7 LTS (`@capacitor/app@7.1.2`); `android:allowBackup="false"` y permiso `ACCESS_NETWORK_STATE` añadidos en `AndroidManifest.xml`; scripts `cap:sync` y `cap:open`. |
| `.env.example` | Documentados `UPLOAD_QUEUE_WINDOW_SIZE=6` y `ALLOW_SERVER_VIDEO_TRANSCODE=false` (sin secretos). |
| `tests/telltv-master-queue-and-40mb.test.ts` | Nueva suite E2E de cola de 6 turnos, anclaje dinámico, excepción admin, subida directa `≤ 40 MiB`, rechazo `413`/`400`/`410`, persistencia tras reinicio y fórmula de bitrate. |
| `tests/telltv-large-tus-and-queue.test.ts` | Pruebas heredadas explícitamente acotadas a `UPLOAD_QUEUE_WINDOW_SIZE=5` y `allowServerTranscode: true` para mantener cobertura de regresión. |

---

## 4. Evidencia de verificación (medida)

- `python3 tools/telltv_research/queue_research/simulate_queue.py` → **PASS** (incluyendo fuzzing de 500 ops, 0 duplicados)
- `python3 tools/telltv_research/video_optimization/experiment_40mb.py` → **PASS** (PSNR/SSIM reales medidos con FFmpeg)
- `python3 tools/telltv_research/upload_integrity/simulate_uploads.py` → **8/8 PASS**
- `python3 tools/telltv_research/storage_analysis/analyze_storage.py` → **PASS**
- `python3 tools/telltv_research/network_simulation/simulate_networks.py` → **PASS**
- `python3 tools/telltv_research/android_compatibility/check_android_env.py` → **PASS**
- `python3 tools/telltv_research/audit_repo.py` → **0 zero-byte, 0 broken imports, 0 missing required modules**
- `tests/telltv-master-queue-and-40mb.test.ts` → **2/2 PASS**
- `tests/telltv-hybrid-playback.test.ts` → **3/3 PASS**
- `tests/telltv-p2p-direct-only.test.ts` → **3/3 PASS**
- `tests/telltv-large-tus-and-queue.test.ts` → **6/6 PASS**
- `firestore.rules.test.ts` → **18/18 PASS**
- `npm run build` (`compile_applet`) → **Build succeeded**
- `npm run lint` (`tsc --noEmit`) → **0 errores**
- `npx cap sync android` → **Sync finished**

---

## 5. Pendientes honestos y pasos faltantes fuera de este entorno

1. **Compilación de APK / AAB**: No se generó binario porque este contenedor no dispone de `JDK 17/21`, `Gradle` ni `Android SDK`. Para compilar fuera de aquí: abrir la carpeta `android/` en Android Studio (`npm run cap:open`), configurar `google-services.json` si se habilitan notificaciones nativas y ejecutar `./gradlew assembleDebug` o `./gradlew bundleRelease` con keystore propio.
2. **Pruebas físicas Android/iOS**: Validar en dispositivos reales Google Sign-In/OAuth en WebView, selección de archivos de galería, optimización `> 40 MiB` (`MediaRecorder`), reproducción híbrida P2P/HTTP bajo NAT móvil/CGNAT y botón Atrás.
3. **Economía de Supabase Storage**: Monitorear el uso real de almacenamiento y egress mensual; si el ciclo se acerca a ocupación alta con videos `> 8 MiB`, los límites gratuitos se superarán.
