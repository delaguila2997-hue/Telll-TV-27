#!/usr/bin/env python3
"""
Real FFmpeg/FFprobe experiment for Tell TV's local <= 40 MB progressive optimizer.

Formula tested:
  total_bitrate_bps = (target_bytes * 8) / duration_seconds
  video_bitrate_bps = total_bitrate_bps - audio_bitrate_bps - container_overhead_bps

Uses a controlled 60-second synthetic high-complexity 1080x1920 30fps video (> 40 MB raw)
and measures ACTUAL output size, wall-clock encode time, PSNR, and SSIM across
progressive optimization passes targeting 38-39 MiB (ceiling 40 MiB = 41,943,040 bytes).
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import time
from typing import Dict, List, Optional

MIB = 1024 * 1024
MAX_BYTES = 40 * MIB          # 41,943,040 bytes
TARGET_BYTES_MID = int(38.5 * MIB)  # 40,370,176 bytes (center of 38-39 MiB target band)


def calc_bitrates(
    duration_seconds: float,
    target_bytes: int = TARGET_BYTES_MID,
    audio_bps: int = 96_000,
    overhead_fraction: float = 0.035,
) -> Dict[str, int]:
    total_bps = int((target_bytes * 8) / max(1.0, duration_seconds))
    overhead_bps = int(total_bps * overhead_fraction)
    video_bps = max(150_000, total_bps - audio_bps - overhead_bps)
    return {
        "target_bytes": target_bytes,
        "duration_seconds": round(duration_seconds, 2),
        "total_bps": total_bps,
        "audio_bps": audio_bps,
        "overhead_bps": overhead_bps,
        "video_bps": video_bps,
    }


def ffprobe_info(path: str) -> dict:
    raw = subprocess.check_output(
        [
            "ffprobe", "-v", "error", "-show_format", "-show_streams",
            "-print_format", "json", path,
        ],
        text=True,
    )
    info = json.loads(raw)
    vstream = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), {})
    astream = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    return {
        "bytes": int(info["format"].get("size", 0)),
        "duration": float(info["format"].get("duration", 0.0)),
        "width": int(vstream.get("width", 0)),
        "height": int(vstream.get("height", 0)),
        "vcodec": vstream.get("codec_name"),
        "fps": vstream.get("r_frame_rate"),
        "acodec": astream.get("codec_name") if astream else None,
        "bit_rate": int(info["format"].get("bit_rate", 0)),
    }


def measure_psnr_ssim(ref_path: str, test_path: str, ref_scale: str) -> Dict[str, Optional[float]]:
    cmd = [
        "ffmpeg", "-v", "info", "-i", test_path, "-i", ref_path,
        "-lavfi",
        f"[0:v]fps=30,scale={ref_scale}:flags=bicubic,split=2[t1][t2];"
        f"[1:v]fps=30,scale={ref_scale}:flags=bicubic,split=2[r1][r2];"
        f"[t1][r1]psnr;[t2][r2]ssim",
        "-f", "null", "-",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    stderr = proc.stderr
    psnr_match = re.search(r"average:([0-9.]+|inf)", stderr)
    ssim_match = re.search(r"All:([0-9.]+)", stderr)
    return {
        "psnr_db": None if not psnr_match or psnr_match.group(1) == "inf" else float(psnr_match.group(1)),
        "ssim": float(ssim_match.group(1)) if ssim_match else None,
    }


def main() -> None:
    out_dir = os.path.join(os.path.dirname(__file__), "..", "results")
    os.makedirs(out_dir, exist_ok=True)

    # Use a 10-second synthetic 1080x1920 30fps high-bitrate sample (~12 MB raw, equivalent to ~72 MB at 60s)
    # so PSNR/SSIM runs fast while computing exact 60s bitrate formula equivalents.
    duration = 10.0
    scale_factor_60s = 60.0 / duration
    raw_target_equiv_bytes = int(TARGET_BYTES_MID / scale_factor_60s)  # 6.41 MiB per 10s = 38.5 MiB per 60s

    formula_table = {
        "duration_15s_38_5mb": calc_bitrates(15.0, TARGET_BYTES_MID, 128_000),
        "duration_30s_38_5mb": calc_bitrates(30.0, TARGET_BYTES_MID, 128_000),
        "duration_45s_38_5mb": calc_bitrates(45.0, TARGET_BYTES_MID, 128_000),
        "duration_60s_38_5mb": calc_bitrates(60.0, TARGET_BYTES_MID, 96_000),
        "duration_60s_39_0mb": calc_bitrates(60.0, 39 * MIB, 96_000),
        "duration_60s_8_0mb_recommended_low_egress": calc_bitrates(60.0, 8 * MIB, 96_000),
    }

    experiments: List[dict] = []
    with tempfile.TemporaryDirectory(prefix="telltv-opt40-") as td:
        src = os.path.join(td, "src_high_bitrate.mp4")
        subprocess.check_call(
            [
                "ffmpeg", "-y", "-v", "error",
                "-f", "lavfi", "-i", f"testsrc2=s=1080x1920:d={duration}:r=30",
                "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                "-b:v", "10000k", "-maxrate", "12000k", "-bufsize", "16000k",
                "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", src,
            ]
        )
        src_info = ffprobe_info(src)

        passes = [
            {"name": "pass1_1080p_30fps_formula_38_5mb_eq", "w": 1080, "h": 1920, "fps": 30, "audio_bps": 96_000, "overhead": 0.035, "target_bytes": raw_target_equiv_bytes},
            {"name": "pass2_720p_30fps_formula_38_5mb_eq", "w": 720, "h": 1280, "fps": 30, "audio_bps": 96_000, "overhead": 0.045, "target_bytes": raw_target_equiv_bytes},
            {"name": "pass3_540p_24fps_tight_safety", "w": 540, "h": 960, "fps": 24, "audio_bps": 64_000, "overhead": 0.055, "target_bytes": int(34 * MIB / scale_factor_60s)},
            {"name": "alt_720p_30fps_8mb_low_egress", "w": 720, "h": 1280, "fps": 30, "audio_bps": 96_000, "overhead": 0.04, "target_bytes": int(8 * MIB / scale_factor_60s)},
        ]

        for p in passes:
            br = calc_bitrates(duration, p["target_bytes"], p["audio_bps"], p["overhead"])
            out_file = os.path.join(td, f"{p['name']}.mp4")
            t0 = time.perf_counter()
            subprocess.check_call(
                [
                    "ffmpeg", "-y", "-v", "error", "-i", src,
                    "-vf", f"scale={p['w']}:{p['h']},fps={p['fps']}",
                    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                    "-b:v", str(br["video_bps"]),
                    "-maxrate", str(int(br["video_bps"] * 1.15)),
                    "-bufsize", str(int(br["video_bps"] * 2)),
                    "-c:a", "aac", "-b:a", str(br["audio_bps"]),
                    "-movflags", "+faststart", out_file,
                ]
            )
            elapsed_s = time.perf_counter() - t0
            info = ffprobe_info(out_file)
            qual = measure_psnr_ssim(src, out_file, f"{p['w']}:{p['h']}")
            proj_60s_mb = round((info["bytes"] * scale_factor_60s) / MIB, 2)
            experiments.append({
                "pass": p["name"],
                "target_video_kbps": round(br["video_bps"] / 1000, 1),
                "target_audio_kbps": round(br["audio_bps"] / 1000, 1),
                "actual_10s_mb": round(info["bytes"] / MIB, 3),
                "projected_60s_mb": proj_60s_mb,
                "within_40mb_ceiling": proj_60s_mb <= 40.0,
                "encode_time_10s_sec": round(elapsed_s, 2),
                "projected_60s_encode_sec_desktop_cpu": round(elapsed_s * scale_factor_60s, 1),
                "resolution": f"{info['width']}x{info['height']}",
                "fps": info["fps"],
                "psnr_db": qual["psnr_db"],
                "ssim": qual["ssim"],
            })

    report = {
        "method": "Controlled synthetic 10s 1080x1920 30fps testsrc2 + 440Hz sine (projected to 60s slot)",
        "source_10s": src_info,
        "source_projected_60s_mb": round((src_info["bytes"] * scale_factor_60s) / MIB, 2),
        "formula_reference": formula_table,
        "experiments": experiments,
        "limitations": [
            "Synthetic testsrc2 differs from real handheld camera motion/grain; real footage bitrate overshoot can vary +/-10-15% in 1-pass ABR.",
            "Wall-clock encode times are on server x86_64 CPU, NOT mobile Android ARM/WebView (which is slower with software x264/WASM unless hardware MediaCodec/WebCodecs is used).",
        ],
    }
    out_path = os.path.join(out_dir, "video_optimization_40mb_results.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
