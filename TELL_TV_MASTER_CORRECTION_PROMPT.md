# TELL TV — PROMPT MAESTRO DE CORRECCIÓN Y ESTADO VERIFICADO

> **Fecha de auditoría y autocorrección:** 2026-12-19  
> **Repositorio:** `/app/applet` (sin `.git`; respaldos originales guardados en `/tmp/telltv_backup/`)  
> **Regla arquitectónica absoluta:** Canal global único sincronizado con hora de Guatemala (UTC-6, sin horario de verano), `1,437` turnos diarios de `60s` (`12:03:00` → `12:00:00` +1d, `180s` transición), cola concurrente de `5` subidas ordenada por `segment_number ASC` con exención para admin/propietario, cero pagos/tokens activos (`TOKENS_SYSTEM_ENABLED = false`), retención mínima, distribución **estrictamente WebRTC P2P directa** (STUN permitido, **TURN/relay prohibido**, **HLS deshabilitado**, **sin fallback HTTP/MP4 para espectadores**).  
> **Nota de honestidad técnica:** Ninguna prueba automatizada ni simulación en contenedor reemplaza pruebas reales con múltiples dispositivos físicos detrás de NAT/CGNAT en redes 4G/5G/Wi-Fi. Sin servidores TURN ni CDN, **ninguna arquitectura WebRTC P2P directa puede garantizar 100% de disponibilidad universal** bajo NAT simétrico estricto.

---

## 1. Inventario de integridad de archivos (ANTES vs. DESPUÉS)

Excluidos: `node_modules`, `.git`, `dist`, `.aistudio`, `.telltv-server`.

| Métrica | ANTES | DESPUÉS | Estado |
|---|---:|---:|---|
| Total de archivos escaneados | 91 | 91 *(+1 este `.md`)* | OK |
| Archivos de 0 bytes | 0 | 0 | OK |
| Archivos < 300 B (todos válidos) | 8 | 8 | OK |
| Archivos de código revisados (`.ts/.tsx/.js/.jsx/.mjs/.cjs`) | 43 *(alcance previo)* / 58 *(escaneo completo)* | 58 | OK |
| Importaciones relativas rotas | 0 | 0 | OK |
| Archivos requeridos de reproducción/compresión ausentes o vacíos | 0 | 0 | OK |

Archivos < 300 B verificados como válidos: `.gitignore` (73 B), `functions/.gitignore` (37 B), `src/main.tsx` (159 B), `src/types/media-bins.d.ts` (209 B), `storage-lifecycle.json` (223 B), `eslint.config.js` (227 B), `firebase-applet-config.json` (286 B), `metadata.json` (295 B).  
Nota de ruta verificada: `VideoUploadModal.tsx` existe e íntegro en `src/components/turnos/VideoUploadModal.tsx`.

---

## 2. Problemas encontrados y **CORREGIDOS** en esta sesión

### A. Estabilidad de reproducción y cliente P2P
1. **Reinicio destructivo del reproductor P2P cada 15 segundos (`src/components/broadcast/LiveBroadcastView.tsx`)**
   - **Causa:** `useEffect` dependía de referencias de objeto/array (`activeManifest`, `activeIceServers`) que cambiaban de identidad en cada respuesta de `syncWithServer()`, destruyendo y reiniciando `P2pSwarmClient` (desperdicio 3×/min y bloqueo infinito si la descarga tardaba ≥ 15 s).
   - **Corrección:** Dependencias estabilizadas por primitivas (`activeVideoId`, `activeManifestHash`, `activeSignalToken`, `activeIceServersKey`) y lectura mediante `useRef` (`activeManifestRef`, `activeIceServersRef`).
2. **Tormenta de peticiones en el borde de cambio de turno (`src/components/broadcast/LiveBroadcastView.tsx`)**
   - **Causa:** `if (liveClock && remainingSeconds <= 0.15) void syncWithServer()` se disparaba repetidamente cada 250 ms sin guarda por segmento ni jitter.
   - **Corrección:** Guarda `lastBoundarySyncKeyRef` por `activeSegmentKey` + jitter aleatorio de `0–1500 ms` con limpieza únicamente al desmontar. Polling `/api/schedule/now` ajustado de `15s` → `30s` y heartbeat de presencia de `12s` → `45s`.
3. **Conteo inflado de desconexiones DataChannel / ICE (`src/lib/p2p/p2pSwarmClient.ts`)**
   - **Causa:** `dc.onclose`, `dc.onerror` y `pc.oniceconnectionstatechange` incrementaban `dcClosedCount` / `iceFailedCount` incluso en cierres intencionales (`teardownPeer()`, `destroy()`).
   - **Corrección:** Campo `closingExpected?: boolean` en `PeerSession`, activado en `teardownPeer()` antes de cerrar `dc`/`pc`, y guarda `!session.closingExpected && !this.destroyed`.
4. **Broadcast WS por cada fragmento (`src/lib/p2p/p2pSwarmClient.ts`)**
   - **Causa:** `broadcastHaveChunk()` emitía `manifest_status` por WebSocket en cada chunk descargado.
   - **Corrección:** Agrupado (máximo cada 5 chunks, cada 2,000 ms, o inmediatamente al completar 100%).
5. **Duplicación permanente de video en RAM (`src/lib/p2p/p2pSeedStore.ts`)**
   - **Causa:** `memoryFallbackStore` retenía copias completas de `ArrayBuffer` incluso tras verificar persistencia en IndexedDB.
   - **Corrección:** Al confirmar lectura/escritura en IndexedDB, se elimina la copia de `memoryFallbackStore` y solo se usa memoria cuando IndexedDB no está disponible.

### B. Escalabilidad, seguridad y aislamiento de señalización WebSocket
6. **Fanout O(N²) en señalización y relay sin restricción de vecinos (`server-p2p.ts`)**
   - **Causa:** `peer_left` y `manifest_status` (`peer_caps`) se enviaban a toda la sala (`N-1`), `signal` permitía apuntar a cualquier `peerId`, `MAX_PEERS_PER_ROOM = 1000` estaba fijo, no había rate-limit de upgrade WS por IP, y un solo `seed` absorbía demasiados vecinos directos.
   - **Corrección:**
     - `knownNeighbors: Set<string>` bidireccional por `RoomPeer` (limpiado en `detachCurrentPeer` y `pruneStalePeers`).
     - `peer_left` y `peer_caps` entregados únicamente a `knownNeighbors`.
     - `signal` verificado contra `knownNeighbors` antes de reenviar SDP/ICE.
     - Límite de vecinos directos por `seed` (`MAX_DIRECT_SEED_NEIGHBORS = 6`), balanceando carga hacia `chunkPeers` y `others`.
     - `MAX_PEERS_PER_ROOM` configurable vía `process.env.P2P_MAX_PEERS_PER_ROOM` (default `5000`).
     - Rate-limit de upgrades WS por IP (`20 / 10s` → HTTP `429`).

### C. Validación FFmpeg/MP4 y métricas
7. **Brecha silenciosa de pérdida de audio y verificación `faststart` en transcodificación (`server.ts`)**
   - **Causa:** `prepareOptimizedVideoFileImpl` validaba `outProbe.hasVideoStream` y duración, pero **no** verificaba que el audio se conservara si el archivo original tenía audio (`initialProbe.hasAudioStream`), ni validaba `isMp4FaststartBeforeMdat(passOutPath)` en archivos transcodificados > 512 KiB.
   - **Corrección:** Agregadas `preservesAudio` y `faststartOk` antes de aceptar un pase de transcodificación.
8. **Saneamiento de reportes de métricas P2P (`server.ts`)**
   - **Corrección:** `POST /api/p2p/metrics` ahora acota cada delta a enteros finitos no negativos con topes por reporte (`clampDelta`) para evitar corrupción por payloads malformados.

### D. Persistencia SQLite WAL y cola de 5 subidas
9. **Tuning SQLite WAL (`server-db.ts`)**
   - **Corrección:** Agregados `PRAGMA cache_size = -65536;` (64 MiB) y `PRAGMA wal_autocheckpoint = 500;`, manteniendo `journal_mode = WAL`, `synchronous = NORMAL`, `foreign_keys = ON`, `busy_timeout = 5000`.
10. **Prevención de bloqueo Head-of-Line en cola de 5 subidas (`server-db.ts`)**
    - **Causa:** Si los 5 titulares de `upload_queue_grants` quedaban inactivos sin sesión `in_progress`, bloqueaban indefinidamente al turno #6 en adelante.
    - **Corrección:** Lease TTL de inactividad configurable (`idleGrantTtlMs`, env `UPLOAD_GRANT_IDLE_TTL_MS`, default `10 min`) en `reconcileUploadQueueGrants()`. Libera temporalmente la concesión inactiva **sin cancelar ni borrar la reserva** y coloca esas reservas detrás de las reservas frescas en espera; si no hay más candidatos frescos elegibles, las reservas inactivas pueden volver a tomar la capacidad libre. Mantiene intacta la exención de admin/propietario.

### E. Reglas de Firestore y blueprint desalineados
11. **Desfase 479/185 s vs. 1,437/60 s (`firestore.rules`, `firestore.rules.test.ts`, `firebase-blueprint.json`)**
    - **Corrección:** `durationSeconds <= 185` → `<= 65`; `segmentNumber <= 479` / `blockNumber <= 479` → `<= 1437`. Test `firestore.rules.test.ts` y descripciones de `firebase-blueprint.json` actualizados en conjunto.

---

## 3. Registro de experimentos y pruebas verificadas (Hipótesis → Resultado)

| Experimento / Prueba | Resultado real verificado |
|---|---|
| `npx tsx --test tests/telltv-p2p-direct-only.test.ts` | **3/3 PASS** (sin TURN/relay, sin HLS/HTTP fallback, `saveSeedVideoFromBlob`, integridad SHA-256, 6 escenarios P2P, cero escrituras en BD si falla P2P, `seed-sync-video` solo propietario/admin). |
| `npx tsx --test tests/telltv-large-tus-and-queue.test.ts` | **6/6 PASS** (TUS resumible, cola de 5 turnos ordenada por `segment_number ASC`, compresión Stage 1 independiente con preservación de orientación/audio). |
| `npx tsx firestore.rules.test.ts` | **18/18 PASS** (incluye `segmentNumber <= 1437` y `durationSeconds <= 65`). |
| Pipeline E2E Python + FFmpeg/FFprobe (`/tmp`) | **OK**: MP4 vertical `360x640` H.264 `yuv420p` + AAC `1ch` (6.0 s, 490,410 B), remux `169.2 ms`, átomos `['ftyp','free','mdat','moov']` → `['ftyp','moov','free','mdat']` (`moovBeforeMdat: true`), chunking 64 KiB (8 chunks), corrupción de 1 byte rechazada, reconstrucción SHA-256 idéntica, decodificación completa `ffmpeg -f null -` sin errores, detección real de pérdida de audio al usar `-an`. |
| Modelo comparativo de señalización (Python, N=1,000, k=12, batch=5) | Reducción de **193,806,000 → 492,000 mensajes (-99.746%)** respecto al broadcast O(N²). |
| Prueba runtime Node (`server-db.ts` + `server-p2p.ts`) | **OK**: `cache_size = -65536`, `wal_autocheckpoint = 500`, `synchronous = 1` (NORMAL); TTL de cola avanzó `resv_6` a los 11 min conservando `resv_1` como `reserved_pending_video`; `peer_caps` y `signal` aislados a **12 vecinos** (`nonNeighborSignalBlocked: true`). |
| `compile_applet` + `lint_applet` (`tsc --noEmit`) | **PASS** (0 errores de compilación y tipos). |

*(Nota: En el entorno de contenedor, los secretos de Supabase Storage no están configurados, por lo que las pruebas de subida/descarga se ejecutaron contra servidor mock local compatible con la API de Supabase Storage.)*

---

## 4. Problemas PENDIENTES / Próximas tareas recomendadas

1. **Pruebas reales multi-dispositivo WebRTC (fuera del contenedor):** Probar 2–10 teléfonos físicos (Android/iOS, Chrome/Safari) en Wi-Fi, 4G y 5G detrás de NAT real. Medir tasa de éxito STUN-only, tiempo a primer fotograma, audio real, cambio de turno y comportamiento en segundo plano.
2. **Pre-warming del turno `t+1`:** El análisis de enjambre en Python mostró que un `seed` con video de `12 MB` sin pre-warming satura a `N ≥ 1,000`. Implementar precarga escalonada de los primeros chunks / manifiesto del siguiente turno (`t+1`) durante los últimos 10–15 s del turno `t` (sujeto a límites de dispositivo y sin usar HTTP fallback para espectadores).
3. **Reproducción progresiva (MSE / fMP4):** Actualmente `fetchAllChunksDirect()` reconstruye el MP4 completo antes de reproducir. Evaluar Media Source Extensions con fMP4 para iniciar reproducción con el primer segmento en lugar de esperar el 100% de la descarga.
4. **Supabase Storage real con Secrets:** Validar subida TUS, `seed-sync-video`, encabezados `Range` (para moderación admin), y borrado automático al finalizar turno con un proyecto Supabase real.
5. **Persistencia de `SESSION_SECRET` en producción:** Definir `SESSION_SECRET` en el entorno/Secrets del despliegue para que los `p2pSignalToken` y hashes no roten al reiniciar el proceso (se mantiene el fallback seguro en memoria `crypto.randomBytes(32)` en desarrollo).
6. **Limpieza de módulos legacy / secundarios (verificar referencias antes de borrar):**
   - `functions/src/index.ts`: aún contiene `TOTAL_DAILY_SEGMENTS = 479` y `durationSeconds = 180` (deshabilitado bajo `FUNCTIONS_AUTHORITATIVE_MODE=disabled_express_active`).
   - `src/components/wallet/WalletView.tsx`: sin importaciones activas (mantener o retirar tras confirmar ausencia de rutas).
   - `hls.js` en `package.json`: verificar ausencia total de imports antes de desinstalar.
   - `package.json` `"start": "node server.ts"`: requiere compilación a JS o `tsx` para arranque de producción en Node estándar.
7. **Escalabilidad extrema (10,000–100,000 espectadores simultáneos):** Un solo proceso Node con señalización en memoria no basta para 50k–100k sockets concurrentes. Para esa escala se requiere sharding por sala/región con pub/sub (ej. Redis) y balanceador L7 con sticky sessions o múltiples nodos de señalización.

---

## 5. Criterios estrictos de aceptación para dar Tell TV por terminado en producción

- [ ] **Reproducción real P2P:** Al menos 3 dispositivos reales en redes distintas reproducen el mismo video de 60 s con audio sincronizado, verificando ruta ICE directa (`host`/`srflx`/`prflx`), cero `relay`, cero HLS y cero descarga HTTP de video por espectadores.
- [ ] **Diagnóstico honesto de NAT:** Cuando WebRTC directo falla por NAT simétrico/CGNAT, el espectador ve el mensaje de bloqueo y la causa exacta (sin emisores, WS caído, ICE fallido, DataChannel cerrado, manifiesto inválido o fragmento corrupto), con **0 escrituras** a BD.
- [ ] **Integridad de compresión:** Todo video transcodificado pasa FFprobe (`h264`, `yuv420p`, dimensiones pares, duración ≥ 90%, audio preservado si existía, `moov` antes de `mdat`) y decodificación completa sin errores antes de reemplazar el archivo.
- [ ] **Cola de 5 turnos:** 6+ usuarios simultáneos respetan el orden por `segment_number ASC`, y las concesiones inactivas se liberan tras el TTL sin cancelar la reserva ni afectar la exención de admin/propietario.
- [ ] **Supabase real y limpieza:** El video se elimina según política de retención mínima tras finalizar el turno sin dejar objetos huérfanos.
- [ ] **Build e integridad:** `npm run build` / `tsc --noEmit` sin errores, 0 archivos de 0 bytes y 0 importaciones rotas.
