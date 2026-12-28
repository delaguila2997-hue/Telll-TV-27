# Tell TV — Laboratorio de Investigación Python (`tools/telltv_research/`)

Herramientas reproducibles (solo stdlib de Python + `ffmpeg`/`ffprobe` locales) para auditar e investigar Tell TV **sin consumir servicios externos ni generar facturación**.

## Ejecutar experimentos

```bash
python3 tools/telltv_research/audit_repo.py
python3 tools/telltv_research/experiment_compression.py
python3 tools/telltv_research/experiment_architectures.py
python3 tools/telltv_research/experiment_zero_byte_and_writes.py
python3 tools/telltv_research/experiment_turn_queue_and_cache.py
```

## Salidas generadas en `tools/telltv_research/results/`

- `audit_report.json` + `file_inventory.csv`: inventario completo, archivos de 0 bytes, importaciones rotas, rutas backend (`100`), módulos desconectados, dependencias sin uso y riesgos de escritura directa no atómica.
- `compression_results.json` + `compression_results.csv`: benchmark real FFmpeg (`libx264` + `aac`, 30 fps alineado con referencia `720×1280`, `faststart`, decodificación completa `-f null -`, PSNR y SSIM) para ~2, 5, 8, 10 y 20 MB/min.
- `architecture_comparison.json` + `architecture_comparison.csv`: modelo matemático de 5 arquitecturas (HTTP directo, HTTP+caché, HLS, P2P directo sin TURN/HTTP, Híbrido HTTP+P2P opcional) para 100 / 1,000 / 10,000 / 100,000 espectadores simultáneos frente a cuota gratuita de referencia de Supabase (1 GB storage / 5 GB egress mensual).
- `zero_byte_experiment.json`: reproducción real en sistema de archivos de cómo una escritura directa trunca a 0 bytes o corrompe en fallo/corte, y prueba de escritura atómica temporal (`fsync` + tamaño > 0 + SHA-256 + `os.replace`).
- `turn_queue_and_cache.json`: verificación formal SQLite de los `1,437` turnos diarios UTC-6 (`12:03` → `12:00` +1d + `180s`), cola progresiva de `5` turnos (1→6, 2→7, 3→8), bloqueo de duplicados y subidas prematuras, cambio de día y política de caché acotada (actual + siguiente).

## Clasificación de evidencia

- **Real / Confirmada en código y disco**: `audit_repo.py`, `experiment_zero_byte_and_writes.py`, `experiment_turn_queue_and_cache.py`.
- **Real / Medida con FFmpeg sobre clip sintético (10 s proyectado a 60 s)**: `experiment_compression.py`.
- **Modelo matemático (NO medición de red real)**: `experiment_architectures.py`.
