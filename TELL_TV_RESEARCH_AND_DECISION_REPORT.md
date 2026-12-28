# Tell TV — Informe de Investigación, Laboratorio Python y Decisión de Arquitectura

> **Fecha:** 2026-12-19  
> **Laboratorio reproducible:** `tools/telltv_research/` (scripts Python + resultados CSV/JSON en `tools/telltv_research/results/`)  
> **Respaldos previos:** `/tmp/telltv_backup/server.ts.pre_atomic` y respaldos previos en `/tmp/telltv_backup/`  
> **Protección económica:** `0` cargos activados, `0` servicios nuevos contratados, `0` pruebas de carga contra Supabase/Firebase reales.

---

## 1. Auditoría completa e integridad (`audit_repo.py`) — **CONFIRMADA**

| Métrica | Antes | Después | Nota |
|---|---:|---:|---|
| Archivos escaneados | 97 | 98 *(+`README.md` del lab)* | Excluidos `node_modules`, `.git`, `dist`, `.aistudio`, `.telltv-server`, `results/` |
| Archivos de 0 bytes | `0` | `0` | Ninguno encontrado en la exportación actual |
| Archivos < 300 B | `8` | `8` | Todos válidos (configs, `.gitignore`, `main.tsx`, `.d.ts`) |
| Importaciones relativas rotas | `0` | `0` | — |
| Módulos requeridos ausentes | `0` | `0` | — |
| Rutas backend en `server.ts` | `100` | `100` | — |
| Módulos `src/` sin importadores | `1` | `1` | `src/components/wallet/WalletView.tsx` (legado de pagos desactivado) |
| Funciones con nombre duplicado entre módulos | `18` | `18` | Principalmente entre `server.ts` y `functions/src/index.ts` (deshabilitado bajo `FUNCTIONS_AUTHORITATIVE_MODE=disabled_express_active`) |
| Candidatos de dependencia sin uso en código | `4` | `4` | `hls.js`, `eslint`, `@types/multer`, `@types/ws` |
| Escrituras directas riesgosas en `server.ts` | `6` | `0` real *(1 interno dentro de `atomicCopyFileSync` en línea 1106)* | Solo queda `server-db.ts:3522` (export JSON legado) |

---

## 2. Causa raíz de archivos vacíos (0 bytes) y protección implementada — **CONFIRMADA**

- **Hallazgo real en código (`server.ts`)**:
  - `server.ts:6683` y `server.ts:7720` usaban `fs.copyFileSync(src, dest)` directo sobre `.seed_sync_*.mp4`.
  - `server.ts:7582`, `8251`, `8304`, `12081` usaban `fs.writeFileSync(dest, buf)` directo sobre la caché local.
  - `server.ts:7929–7934` (`ensureVideoP2pManifest`) y `server.ts:8285` (recuperación de avatar desde Supabase) **no rechazaban respuestas upstream vacías (`0 bytes`)** antes de escribir en disco o sobrescribir SQLite.
  - `server.ts:5973` (`/api/media/prepare/compress`) borraba el archivo anterior sin comprobar `stableStat.size > 0`.
  - `server.ts:5516` y `5739` inicializan `.part` en 0 bytes de forma intencional para subida resumible (correcto *solo* mientras no se promueva como archivo completo).
- **Reproducción en `experiment_zero_byte_and_writes.py`**:
  - Escritura directa + fallo tras abrir truncó el archivo válido (`20,480 B` → **`0 B`**); fallo a mitad dejó **`6,826 B`** corruptos.
  - Escritura atómica (`tmp` → `fsync` → `size > 0` → `SHA-256` → `os.replace`) conservó `20,480 B` válidos en **100%** de los escenarios de fallo y rechazó payloads vacíos (`empty_upstream_rejected: true`).
- **Corrección aplicada en `server.ts`**:
  - Nuevos helpers `atomicWriteBufferSync` y `atomicCopyFileSync` (rechazo de `0 bytes`, archivo temporal único, `fsyncSync`, verificación exacta de tamaño y `fs.renameSync`).
  - Guardas `length <= 0` en recuperación de avatar desde Supabase y staging de manifiesto P2P, más guarda `stableStat.size > 0` en `/api/media/prepare/compress`.

---

## 3. Mapa real del recorrido de un vídeo (etapa → responsable → riesgo) — **CONFIRMADA**

1. **Selección y validación local**: `src/components/turnos/VideoUploadModal.tsx` (tipo, tamaño, duración).
2. **Compresión previa opcional (Stage 1)**: `POST /api/media/prepare/{init,compress}` en `server.ts` → `prepareOptimizedVideoFileImpl` (`libx264` + `aac`, `faststart`, preservación de audio verificada).
3. **Subida por fragmentos TUS/resumible**: `PUT /api/media/upload/chunk/:uploadId` → `.part` con offset verificado en transacción SQLite (`upload_sessions`).
4. **Confirmación, manifiesto SHA-256 y Storage**: `POST /api/media/upload/complete/:uploadId` → `computeP2pChunkHashesFromFile` → `SupabaseStorageAdapter.uploadFile` (o caché local si no hay secretos) → copia atómica `.seed_sync_*.mp4` para `saveSeedVideoFromBlob()`.
5. **Autorización de turno y cola de 5**: `server-db.ts` (`reconcileUploadQueueGrants`, orden `segment_number ASC`, TTL de inactividad `10 min`, exención admin).
6. **Publicación de programación**: `GET /api/schedule/now` (devuelve `p2pManifest`, `p2pSignalToken`, `p2pIceServers` STUN-only; sin URL HTTP/HLS en modo actual).
7. **Señalización y distribución**: `server-p2p.ts` (`knownNeighbors` bidireccional, sin TURN) + `src/lib/p2p/p2pSwarmClient.ts` + `src/lib/p2p/p2pSeedStore.ts`.
8. **Reproducción**: `src/components/broadcast/LiveBroadcastView.tsx` → `<video>` reconstruye MP4 tras verificar hashes.
9. **Eliminación / retención mínima**: limpieza de `.part`/temporales en `server.ts` y expiración de semillas en IndexedDB (`purgeExpiredSeeds`).

---

## 4. Compresión óptima real (`experiment_compression.py`) — **CONFIRMADA (sobre clip sintético 10 s proyectado a 60 s)**

> *Nota metodológica:* La primera corrida mezcló 24 fps contra una referencia de 30 fps (confundiendo el cálculo PSNR). El **Investigador B** detectó la variable confusora y se repitió con **30 fps alineados** en los 5 perfiles:

| Perfil | Resolución @ 30fps | Bitrate v/a (kbps) | Proy. 60s (MB) | PSNR (dB) | SSIM | `faststart` | Audio | Decode `-f null` | Descarga @ 2 Mbps | Descarga @ 5 Mbps |
|---|---|---|---:|---:|---:|:---:|:---:|:---:|---:|---:|
| ~2 MB/min | `360×640` | 210 / 48 | `1.81 MB` | 31.81 | 0.9360 | Sí | Sí | OK | 7.24 s | 2.90 s |
| **~5 MB/min** | **`540×960`** | **590 / 64** | **`4.74 MB`** | **34.67** | **0.9613** | Sí | Sí | OK | **18.96 s** | **7.58 s** |
| **~8 MB/min** | **`720×1280`** | **980 / 96** | **`7.73 MB`** | **38.00** | **0.9834** | Sí | Sí | OK | **30.92 s** | **12.37 s** |
| ~10 MB/min | `720×1280` | 1260 / 96 | `9.70 MB` | 39.10 | 0.9863 | Sí | Sí | OK | 38.80 s | 15.52 s |
| ~20 MB/min | `720×1280` | 2600 / 128 | `19.33 MB` | 42.99 | 0.9944 | Sí | Sí | OK | **77.32 s (>60s)** | 30.93 s |

**Conclusión:** El rango óptimo es **`5–8 MB/min`**. Pasar de `10` a `20 MB/min` solo mejora `+0.0081 SSIM`, duplica costes y hace imposible descargar el archivo en `60 s` sobre redes de `2 Mbps`. *(Límite: medición sobre `testsrc2` sintético; falta validar con vídeo real grabado en cámara móvil.)*

---

## 5. Comparación de las 5 arquitecturas (`experiment_architectures.py`) — **MODELO MATEMÁTICO (NO medición de red real)**

Supuestos explícitos: `5 MB`/vídeo, `1,437` turnos/día, `15` turnos vistos/espectador/día promedio, cuota gratuita de referencia Supabase = **`1 GB` almacenamiento / `5 GB` egress mensual**.

| Arquitectura | Disponibilidad est. | Bloqueo NAT est. | Egress/día @ 100 esp. | Egress/día @ 1,000 esp. | Egress/día @ 10,000 esp. | Días en 5 GB/mes @ 1,000 esp. |
|---|---:|---:|---:|---:|---:|---:|
| 1. HTTP directo | 99.5% | 0% | 7.32 GB | 73.24 GB | 732.42 GB | 0.07 días |
| 2. HTTP + caché temp./prewarm | 99.7% | 0% | 6.01 GB | 60.06 GB | 600.59 GB | 0.08 días |
| 3. HLS segmentado | 99.7% | 0% | 7.76 GB | 77.64 GB | 776.37 GB | 0.06 días |
| 4. WebRTC P2P directo solo (sin TURN/HTTP) | ~81–86% | **~9.8–20.2%** *(modelo optimista; peor bajo CGNAT estricto)* | **7.02 GB** *(1 seed sync/turno)* | **7.02 GB** | **7.02 GB** | 0.71 días |
| **5. Híbrida HTTP + P2P opcional** | **99.6%** | **0%** | 5.34 GB | 36.91 GB | 256.81 GB | 0.14 días |

### Revisión independiente (Investigadores A / B / C)
- **Investigador A (Hipótesis):** La arquitectura **híbrida HTTP base + P2P opcional** cumple el objetivo de producto: reproducción fiable sin bloquear al usuario por NAT ni ausencia de `seed`, reduciendo 30–65% el tráfico cuando existen pares.
- **Investigador B (Refutación):** Bajo `1,437` turnos diarios de `5 MB`, **incluso descargar 1 sola copia por turno** (`seed-sync`) consume **`7.02 GB/día` (`210.5 GB/mes`)**, agotando un plan gratuito de `5 GB/mes` en **`0.71 días`**. Ni HTTP directo ni P2P directo con `seed-sync` caben gratis en 1,000+ usuarios diarios sin una capa de egress cero/muy bajo o menor volumen de turnos/tamaño.
- **Investigador C (Veredicto verificado):**
  - La hipótesis del usuario (*HTTP base + P2P opcional*) es **CORRECTA en fiabilidad** frente a P2P-only (que bloquea a usuarios tras NAT simétrico y falla si el emisor se desconecta).
  - La política actual en el código **sigue en modo P2P-only estricto** (`410 Gone` en `/api/media/video/:videoId`, verificado por `tests/telltv-p2p-direct-only.test.ts`). **No se cambió en silencio** para respetar los contratos de prueba existentes y la autorización explícita del propietario.

---

## 6. Estado de verificación por niveles

| Nivel | Estado | Evidencia |
|---|---|---|
| Nivel 1 — Integridad, unitarias y máquina de estados | **APROBADO** | `audit_repo.py` (`0` vacíos, `0` imports rotos), `experiment_zero_byte_and_writes.py`, `experiment_turn_queue_and_cache.py` (`1,437` turnos UTC-6, cola 1→6/2→7/3→8, duplicados y prematuros bloqueados), `firestore.rules.test.ts` (`18/18`). |
| Nivel 2 — Subida, validación, compresión y descarga (mock local) | **APROBADO** | `telltv-p2p-direct-only.test.ts` (`3/3`), `telltv-large-tus-and-queue.test.ts` (`6/6`), `experiment_compression.py` (`PSNR/SSIM`, `faststart`, decode). *(NO probado aún contra Supabase Storage real con Secrets.)* |
| Nivel 3 — Reproducción real 60s en navegador/Android | **NO VERIFICADA** | Requiere dispositivo físico fuera del contenedor. |
| Nivel 4 — Interrupción/recuperación real de red móvil | **NO VERIFICADA** | Solo simulada en tests unitarios/harness. |
| Nivel 5 — Varios espectadores simultáneos reales | **NO VERIFICADA** | Requiere dispositivos reales en Wi-Fi/4G/5G distintos. |
| Nivel 6 — Simulación 100 / 1,000 / 10,000 / 100,000 | **MODELADA** | `architecture_comparison.csv` / `.json` (modelo matemático). |
| Nivel 7 — Prueba real controlada con usuarios | **NO VERIFICADA** | Pendiente de despliegue. |

---

## 7. Clasificación final de conclusiones

- **CONFIRMADA**: `0` archivos de 0 bytes; causas reales de riesgo de 0 bytes en `server.ts` corregidas con escritura atómica; matemática exacta `1,437 × 60s + 180s = 86,400s` UTC-6; máquina de estados 5 turnos + liberación secuencial; rango óptimo `5–8 MB/min` (`PSNR 34.7–38.0 dB`, `SSIM 0.961–0.983`, `faststart`); `compile_applet`, `lint_applet`, suites Node y reglas Firestore pasan.
- **PARCIALMENTE CONFIRMADA**: El benchmark de compresión usó un clip sintético `testsrc2` de 10 s proyectado a 60 s (no vídeo de cámara móvil).
- **HIPÓTESIS**: Híbrido HTTP + P2P opcional reduce 30–65% de egress manteniendo ~99.6% de disponibilidad sin TURN de pago.
- **NO VERIFICADA**: Reproducción real en Android/iOS, rendimiento real de Supabase Storage con Secrets, tasa real de éxito WebRTC STUN-only en operadores móviles de Guatemala/LATAM.

---

## 8. Prompt final de implementación (para cuando decidas habilitar HTTP base + P2P opcional)

> *Ejecutar solo si autorizas sustituir la restricción actual P2P-only por la arquitectura híbrida HTTP + P2P opcional:*
>
> 1. **Objetivo:** Habilitar una bandera de entorno `PLAYBACK_DELIVERY_MODE=hybrid_http_p2p` (manteniendo `p2p_only` como opción reversible) para que la reproducción **nunca** se bloquee por ausencia de `seed` o NAT simétrico.
> 2. **Backend (`server.ts`):**
>    - Cuando `PLAYBACK_DELIVERY_MODE=hybrid_http_p2p`, servir `/api/media/video/:videoId` y `/api/schedule/now` con URL firmada temporal de vida corta (solo para el turno actual y `t+1`), con soporte `Range` (`206 Partial Content`) y caché de navegador corta.
>    - Mantener `410 Gone` en `/api/media/hls/*` salvo que se active explícitamente segmentación HLS en una fase posterior.
>    - Ajustar `RECOMMENDED_STORED_VIDEO_BYTES` hacia un objetivo de `5–8 MB` por vídeo de `60s` (`540×960`–`720×1280 @ 30fps`, `faststart`).
> 3. **Frontend (`src/components/broadcast/LiveBroadcastView.tsx` y `src/lib/p2p/`):**
>    - Intentar descarga P2P opcional con timeout corto (`3–5s`) únicamente cuando existan pares verificados y las restricciones del dispositivo lo permitan.
>    - Si P2P falla, expira o no hay `seed`, cambiar automáticamente al stream HTTP firmado sin bloquear la pantalla ni perder el offset del turno.
>    - Mantener caché local acotada estrictamente a vídeo actual + siguiente (`<= 2–3` vídeos / `<= 32 MB`), purgando al cambiar de turno.
> 4. **Pruebas obligatorias antes de aceptar:**
>    - Ejecutar `telltv-large-tus-and-queue.test.ts`, `firestore.rules.test.ts` y una nueva suite `telltv-hybrid-playback.test.ts` verificando fallback HTTP en `< 5s` ante fallo P2P, manteniendo intacto `p2p_only` cuando la bandera esté activada.
>    - Validar en 3 teléfonos reales (Android Chrome / iOS Safari, Wi-Fi y 4G/5G) reproducción continua de `60s` con audio, cambio de turno y cero archivos huérfanos en Supabase.
> 5. **Límite económico obligatorio:** Confirmar antes de abrir tráfico público que el proveedor de almacenamiento/egress elegido soporta el volumen estimado (`>= 210 GB/mes` incluso con `1` lectura por turno de `5 MB` × `1,437` turnos/día) sin cargos inesperados.
