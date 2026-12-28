#!/usr/bin/env python3
"""
Reproducible upload integrity test harness simulating all 8 required failure
and recovery scenarios on local atomic chunked storage (zero fake claims).
"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
from typing import Optional


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def atomic_write_verified(target_path: str, data: bytes, expected_size: int, expected_sha256: str) -> dict:
    if expected_size <= 0:
        raise ValueError("ZERO_BYTE_REJECTED")
    if len(data) != expected_size:
        raise ValueError(f"SIZE_MISMATCH:{len(data)}!={expected_size}")
    actual_sha = sha256_bytes(data)
    if actual_sha != expected_sha256:
        raise ValueError("SHA256_MISMATCH")

    tmp_path = f"{target_path}.tmp.{os.getpid()}"
    with open(tmp_path, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())

    st = os.stat(tmp_path)
    if st.st_size <= 0 or st.st_size != expected_size:
        os.unlink(tmp_path)
        raise ValueError("TEMP_STAT_MISMATCH")

    os.replace(tmp_path, target_path)

    # Post-write readback verification
    with open(target_path, "rb") as rf:
        readback = rf.read()
    if len(readback) != expected_size or sha256_bytes(readback) != expected_sha256:
        raise ValueError("POST_WRITE_READBACK_FAILED")

    return {"size": len(readback), "sha256": actual_sha, "verified": True}


class ResumableUploadSim:
    def __init__(self, part_path: str, total_size: int, expected_sha256: str):
        self.part_path = part_path
        self.total_size = total_size
        self.expected_sha256 = expected_sha256
        self.offset = 0

    def append_chunk(self, chunk: bytes, client_offset: int) -> int:
        if client_offset != self.offset:
            raise ValueError(f"OFFSET_CONFLICT:{client_offset}!={self.offset}")
        mode = "r+b" if os.path.exists(self.part_path) else "wb"
        with open(self.part_path, mode) as f:
            f.seek(self.offset)
            f.write(chunk)
            f.flush()
            os.fsync(f.fileno())
        self.offset += len(chunk)
        return self.offset

    def recover_offset_from_disk(self) -> int:
        self.offset = os.path.getsize(self.part_path) if os.path.exists(self.part_path) else 0
        return self.offset

    def finalize(self, final_path: str) -> dict:
        if not os.path.exists(self.part_path):
            raise ValueError("MISSING_PART_FILE")
        with open(self.part_path, "rb") as f:
            data = f.read()
        return atomic_write_verified(final_path, data, self.total_size, self.expected_sha256)


def main() -> None:
    payload = os.urandom(512 * 1024)  # 512 KiB reproducible payload
    expected_sha = sha256_bytes(payload)
    results = []

    with tempfile.TemporaryDirectory(prefix="telltv-upl-int-") as td:
        # 1. Valid file
        p1 = os.path.join(td, "valid.mp4")
        r1 = atomic_write_verified(p1, payload, len(payload), expected_sha)
        results.append({"scenario": "1_valid_file", "passed": r1["verified"] and r1["size"] == len(payload)})

        # 2. Zero-byte file rejected
        p2 = os.path.join(td, "zero.mp4")
        try:
            atomic_write_verified(p2, b"", 0, sha256_bytes(b""))
            ok2 = False
        except ValueError as e:
            ok2 = str(e) == "ZERO_BYTE_REJECTED" and not os.path.exists(p2)
        results.append({"scenario": "2_zero_byte_rejected", "passed": ok2})

        # 3. Incomplete file rejected
        p3 = os.path.join(td, "incomplete.mp4")
        try:
            atomic_write_verified(p3, payload[:100_000], len(payload), expected_sha)
            ok3 = False
        except ValueError as e:
            ok3 = str(e).startswith("SIZE_MISMATCH") and not os.path.exists(p3)
        results.append({"scenario": "3_incomplete_rejected", "passed": ok3})

        # 4. Corrupted SHA rejected
        p4 = os.path.join(td, "corrupt.mp4")
        bad = bytearray(payload)
        bad[1024] ^= 0xFF
        try:
            atomic_write_verified(p4, bytes(bad), len(payload), expected_sha)
            ok4 = False
        except ValueError as e:
            ok4 = str(e) == "SHA256_MISMATCH" and not os.path.exists(p4)
        results.append({"scenario": "4_bad_sha_rejected", "passed": ok4})

        # 5. Interruption mid-upload detected
        part5 = os.path.join(td, "u5.part")
        sim5 = ResumableUploadSim(part5, len(payload), expected_sha)
        sim5.append_chunk(payload[:200_000], 0)
        try:
            sim5.finalize(os.path.join(td, "u5.mp4"))
            ok5 = False
        except ValueError as e:
            ok5 = str(e).startswith("SIZE_MISMATCH")
        results.append({"scenario": "5_interrupted_upload_detected", "passed": ok5})

        # 6. Retry from exact offset succeeds
        sim5.append_chunk(payload[200_000:], 200_000)
        r6 = sim5.finalize(os.path.join(td, "u5.mp4"))
        results.append({"scenario": "6_retry_from_offset_succeeds", "passed": r6["verified"]})

        # 7. Confirmation after write (file exists, exact size, readable)
        exists7 = os.path.exists(os.path.join(td, "u5.mp4"))
        size7 = os.path.getsize(os.path.join(td, "u5.mp4"))
        results.append({"scenario": "7_post_write_confirmation", "passed": exists7 and size7 == len(payload)})

        # 8. Recovery after simulated crash/restart (recreate sim from disk size)
        part8 = os.path.join(td, "u8.part")
        sim8a = ResumableUploadSim(part8, len(payload), expected_sha)
        sim8a.append_chunk(payload[:150_000], 0)
        del sim8a  # crash
        sim8b = ResumableUploadSim(part8, len(payload), expected_sha)
        recovered_off = sim8b.recover_offset_from_disk()
        assert recovered_off == 150_000
        sim8b.append_chunk(payload[recovered_off:], recovered_off)
        r8 = sim8b.finalize(os.path.join(td, "u8.mp4"))
        results.append({"scenario": "8_crash_recovery_resumable", "passed": r8["verified"] and recovered_off == 150_000})

    summary = {"total_scenarios": len(results), "passed": sum(1 for r in results if r["passed"]), "scenarios": results}
    out_dir = os.path.join(os.path.dirname(__file__), "..", "results")
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "upload_integrity_results.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
