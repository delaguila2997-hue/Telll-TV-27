#!/usr/bin/env python3
"""Tell TV — Zero-Byte & Truncated Write Root-Cause Reproduction + Atomic Write Proof.

Demonstrates:
  1. How direct open('wb') / writeFileSync / partial copy produces 0-byte or truncated files on failure.
  2. How temp-file + fsync + non-empty check + SHA-256 verify + atomic os.replace preserves the last valid file 100% of the time.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
from datetime import datetime, timezone
from pathlib import Path

RESULTS_DIR = Path(__file__).resolve().parent / "results"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(65536), b""):
            h.update(block)
    return h.hexdigest()


def unsafe_direct_write(target: Path, payload: bytes, fail_mode: str) -> None:
    """Mirrors direct fs.writeFileSync / copy without temp staging."""
    with target.open("wb") as f:
        if fail_mode == "crash_immediately_after_open":
            raise RuntimeError("Simulated crash immediately after truncating target")
        if fail_mode == "partial_write":
            f.write(payload[: len(payload) // 3])
            raise RuntimeError("Simulated disk-full / interrupt mid-write")
        f.write(payload)


def safe_atomic_write(target: Path, payload: bytes, expected_sha256: str, fail_mode: str) -> None:
    """Temp staging -> fsync -> size > 0 -> SHA-256 match -> atomic replace."""
    tmp = target.parent / f".{target.name}.{os.getpid()}.tmp"
    try:
        with tmp.open("wb") as f:
            if fail_mode == "crash_immediately_after_open":
                raise RuntimeError("Simulated crash immediately after opening temp file")
            if fail_mode == "partial_write":
                f.write(payload[: len(payload) // 3])
                raise RuntimeError("Simulated disk-full / interrupt mid-write")
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        if tmp.stat().st_size <= 0:
            raise ValueError("Refusing to promote 0-byte file")
        if sha256_file(tmp) != expected_sha256:
            raise ValueError("Refusing to promote file with SHA-256 mismatch")
        os.replace(tmp, target)
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise


def main() -> None:
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="telltv_zerobyte_lab_"))
    try:
        valid_v1 = b"TELLTV_VALID_MP4_V1_" * 1024
        valid_v1_hash = hashlib.sha256(valid_v1).hexdigest()
        valid_v2 = b"TELLTV_VALID_MP4_V2_" * 1024
        valid_v2_hash = hashlib.sha256(valid_v2).hexdigest()

        cases = []
        for mode in ["crash_immediately_after_open", "partial_write", "ok"]:
            # Unsafe direct write test
            u_target = tmp_dir / f"unsafe_{mode}.mp4"
            u_target.write_bytes(valid_v1)
            err_u = None
            try:
                unsafe_direct_write(u_target, valid_v2, mode)
            except Exception as exc:
                err_u = str(exc)
            u_size = u_target.stat().st_size
            u_hash = sha256_file(u_target)

            # Safe atomic write test
            s_target = tmp_dir / f"safe_{mode}.mp4"
            s_target.write_bytes(valid_v1)
            err_s = None
            try:
                safe_atomic_write(s_target, valid_v2, valid_v2_hash, mode)
            except Exception as exc:
                err_s = str(exc)
            s_size = s_target.stat().st_size
            s_hash = sha256_file(s_target)

            cases.append({
                "scenario": mode,
                "unsafe_final_bytes": u_size,
                "unsafe_became_zero_byte": u_size == 0,
                "unsafe_corrupted_or_lost_v1": (u_hash != valid_v1_hash and u_hash != valid_v2_hash),
                "unsafe_error": err_u,
                "safe_final_bytes": s_size,
                "safe_became_zero_byte": s_size == 0,
                "safe_preserved_v1_or_promoted_valid_v2": (s_hash == valid_v1_hash or s_hash == valid_v2_hash),
                "safe_error": err_s,
            })

        # Empty-upstream-response guard simulation
        empty_target = tmp_dir / "safe_empty_upstream.mp4"
        empty_target.write_bytes(valid_v1)
        empty_rejected = False
        try:
            safe_atomic_write(empty_target, b"", hashlib.sha256(b"").hexdigest(), "ok")
        except ValueError:
            empty_rejected = True

        # Check leftover temp files
        leftover_tmps = [p.name for p in tmp_dir.glob("*.tmp")]

        report = {
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "evidence_type": "real_filesystem_atomic_write_experiment",
            "cases": cases,
            "empty_upstream_rejected": empty_rejected,
            "empty_upstream_preserved_v1": sha256_file(empty_target) == valid_v1_hash,
            "leftover_temp_files": leftover_tmps,
        }
        (RESULTS_DIR / "zero_byte_experiment.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps(report, indent=2))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
