#!/usr/bin/env python3
"""Tell TV — Real FFmpeg 60-Second Compression & Quality Benchmark (PSNR/SSIM).

Compares target budgets of ~2, 5, 8, 10, and 20 MB per 60s vertical video using
REAL ffmpeg/ffprobe encoding, faststart atom verification, audio retention check,
and PSNR/SSIM objective quality measurement against the synthetic 720x1280 source.

Outputs:
  - tools/telltv_research/results/compression_results.csv
  - tools/telltv_research/results/compression_results.json
"""
from __future__ import annotations

import csv
import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

RESULTS_DIR = Path(__file__).resolve().parent / "results"


def find_mp4_atoms(path: str) -> list[tuple[str, int, int]]:
    atoms: list[tuple[str, int, int]] = []
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        pos = 0
        while pos + 8 <= size:
            f.seek(pos)
            hdr = f.read(8)
            if len(hdr) < 8:
                break
            box_size, box_type = struct.unpack(">I4s", hdr)
            name = box_type.decode("ascii", errors="replace")
            header_len = 8
            if box_size == 1:
                ext = f.read(8)
                if len(ext) < 8:
                    break
                box_size = struct.unpack(">Q", ext)[0]
                header_len = 16
            elif box_size == 0:
                box_size = size - pos
            atoms.append((name, pos, box_size))
            if box_size < header_len:
                break
            pos += box_size
    return atoms


def probe_file(path: str) -> dict:
    raw = subprocess.check_output(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
        text=True,
    )
    return json.loads(raw)


def measure_psnr_ssim(ref_path: str, dist_path: str, width: int, height: int) -> tuple[float | None, float | None]:
    # Scale distorted back to reference resolution to compare objectively
    fc = (
        f"[0:v]scale={width}:{height}:flags=bicubic[dist];"
        f"[dist][1:v]ssim=stats_file=-[s1];"
        f"[dist][1:v]psnr=stats_file=-[p1]"
    )
    # Use two clean separate filter invocations so parsing is unambiguous
    psnr_cmd = [
        "ffmpeg", "-v", "info", "-i", dist_path, "-i", ref_path,
        "-lavfi", f"[0:v]scale={width}:{height}:flags=bicubic[d];[d][1:v]psnr",
        "-f", "null", "-",
    ]
    ssim_cmd = [
        "ffmpeg", "-v", "info", "-i", dist_path, "-i", ref_path,
        "-lavfi", f"[0:v]scale={width}:{height}:flags=bicubic[d];[d][1:v]ssim",
        "-f", "null", "-",
    ]
    p_out = subprocess.run(psnr_cmd, capture_output=True, text=True).stderr
    s_out = subprocess.run(ssim_cmd, capture_output=True, text=True).stderr
    psnr_m = re.search(r"average:([0-9.]+)", p_out)
    ssim_m = re.search(r"All:([0-9.]+)", s_out)
    return (
        round(float(psnr_m.group(1)), 2) if psnr_m else None,
        round(float(ssim_m.group(1)), 4) if ssim_m else None,
    )


def main() -> None:
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    # Use 10-second representative high-motion clip and extrapolate 60s size cleanly,
    # keeping CPU fast while measuring REAL codec compression ratios & PSNR/SSIM.
    sample_dur_s = 10
    scale_to_60s = 60.0 / sample_dur_s
    ref_w, ref_h = 720, 1280

    profiles = [
        {"label": "target_2MB_min", "target_mb_60s": 2, "w": 360, "h": 640, "fps": 30, "v_kbps": 210, "a_kbps": 48},
        {"label": "target_5MB_min", "target_mb_60s": 5, "w": 540, "h": 960, "fps": 30, "v_kbps": 590, "a_kbps": 64},
        {"label": "target_8MB_min", "target_mb_60s": 8, "w": 720, "h": 1280, "fps": 30, "v_kbps": 980, "a_kbps": 96},
        {"label": "target_10MB_min", "target_mb_60s": 10, "w": 720, "h": 1280, "fps": 30, "v_kbps": 1260, "a_kbps": 96},
        {"label": "target_20MB_min", "target_mb_60s": 20, "w": 720, "h": 1280, "fps": 30, "v_kbps": 2600, "a_kbps": 128},
    ]

    tmp = tempfile.mkdtemp(prefix="telltv_comp_lab_")
    rows: list[dict] = []
    try:
        ref_path = os.path.join(tmp, "ref_720x1280_30fps.mp4")
        t0 = time.time()
        # Synthetic clip with detail + motion (testsrc2) + audio tone (sine)
        subprocess.check_call([
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", f"testsrc2=size={ref_w}x{ref_h}:rate=30:duration={sample_dur_s}",
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={sample_dur_s}",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "128k", "-shortest", "-movflags", "+faststart",
            ref_path,
        ])
        ref_bytes = os.path.getsize(ref_path)
        ref_gen_s = round(time.time() - t0, 2)

        for prof in profiles:
            out_path = os.path.join(tmp, f"{prof['label']}.mp4")
            maxrate = int(prof["v_kbps"] * 1.25)
            bufsize = int(prof["v_kbps"] * 2.0)
            enc_t0 = time.time()
            subprocess.check_call([
                "ffmpeg", "-y", "-v", "error",
                "-i", ref_path,
                "-vf", f"scale={prof['w']}:{prof['h']}:flags=lanczos,fps={prof['fps']}",
                "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "main", "-pix_fmt", "yuv420p",
                "-b:v", f"{prof['v_kbps']}k", "-maxrate", f"{maxrate}k", "-bufsize", f"{bufsize}k",
                "-g", str(prof["fps"] * 2), "-keyint_min", str(prof["fps"] * 2), "-sc_threshold", "0",
                "-c:a", "aac", "-ac", "2", "-ar", "44100", "-b:a", f"{prof['a_kbps']}k",
                "-movflags", "+faststart",
                out_path,
            ])
            enc_s = round(time.time() - enc_t0, 2)
            out_bytes = os.path.getsize(out_path)
            projected_60s_mb = round((out_bytes * scale_to_60s) / (1024 * 1024), 2)

            atoms = find_mp4_atoms(out_path)
            atom_pos = {name: pos for name, pos, _ in atoms}
            faststart_ok = ("moov" in atom_pos and "mdat" in atom_pos and atom_pos["moov"] < atom_pos["mdat"])

            pr = probe_file(out_path)
            v_st = next((s for s in pr["streams"] if s["codec_type"] == "video"), None)
            a_st = next((s for s in pr["streams"] if s["codec_type"] == "audio"), None)
            dur = round(float(pr["format"]["duration"]), 2)

            # Full null decode check
            dec_rc = subprocess.run(["ffmpeg", "-v", "error", "-i", out_path, "-f", "null", "-"], capture_output=True).returncode
            psnr_db, ssim_score = measure_psnr_ssim(ref_path, out_path, ref_w, ref_h)

            # Real mobile download time at 2 Mbps and 5 Mbps for projected 60s file
            est_dl_2mbps_s = round((projected_60s_mb * 8) / 2.0, 2)
            est_dl_5mbps_s = round((projected_60s_mb * 8) / 5.0, 2)

            # Storage & egress implications for 1,437 daily slots (assuming 1 full copy per viewer vs 6 active videos)
            egress_1000_viewers_gb_day = round((projected_60s_mb * 1000 * 1437) / 1024.0, 1)

            rows.append({
                "label": prof["label"],
                "target_mb_60s": prof["target_mb_60s"],
                "resolution": f"{prof['w']}x{prof['h']}",
                "fps": prof["fps"],
                "video_kbps": prof["v_kbps"],
                "audio_kbps": prof["a_kbps"],
                "sample_10s_bytes": out_bytes,
                "projected_60s_mb": projected_60s_mb,
                "encode_10s_sec": enc_s,
                "projected_encode_60s_sec": round(enc_s * scale_to_60s, 1),
                "psnr_db": psnr_db,
                "ssim": ssim_score,
                "moov_before_mdat": faststart_ok,
                "has_video": bool(v_st and v_st["codec_name"] == "h264"),
                "has_audio": bool(a_st and a_st["codec_name"] == "aac"),
                "duration_s": dur,
                "null_decode_ok": dec_rc == 0,
                "est_dl_2mbps_s": est_dl_2mbps_s,
                "est_dl_5mbps_s": est_dl_5mbps_s,
                "egress_1000_full_viewers_gb_day": egress_1000_viewers_gb_day,
            })

        csv_path = RESULTS_DIR / "compression_results.csv"
        with csv_path.open("w", newline="", encoding="utf-8") as fh:
            w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
            w.writeheader()
            w.writerows(rows)

        payload = {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "evidence_type": "real_ffmpeg_encode_and_psnr_ssim_benchmark_on_10s_synthetic_source_projected_to_60s",
            "note": "Real testsrc2+sine synthetic clip encoded with libx264/aac. Real camera footage compresses differently (typically similar or smaller bitrate for static scenes, higher for handheld noise).",
            "reference_10s_bytes": ref_bytes,
            "reference_gen_sec": ref_gen_s,
            "results": rows,
        }
        (RESULTS_DIR / "compression_results.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
        print(json.dumps(payload, indent=2))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
