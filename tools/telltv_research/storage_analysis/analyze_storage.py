#!/usr/bin/env python3
"""
Storage footprint & Supabase egress analysis for Tell TV (40 MiB vs 8 MiB vs 5 MiB per slot).
"""
from __future__ import annotations

import json
import os

DAILY_SLOTS = 1437
DAYS_PER_MONTH = 30
MIB = 1024 * 1024


def dir_stats(root: str) -> dict:
    total_bytes = 0
    file_count = 0
    zero_byte = 0
    skip = {"node_modules", ".git", "dist", "android"}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in skip]
        for name in filenames:
            p = os.path.join(dirpath, name)
            try:
                sz = os.path.getsize(p)
                total_bytes += sz
                file_count += 1
                if sz == 0:
                    zero_byte += 1
            except OSError:
                pass
    return {"file_count": file_count, "total_mb": round(total_bytes / MIB, 2), "zero_byte_files": zero_byte}


def main() -> None:
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
    repo_stats = dir_stats(repo_root)

    profiles = []
    for label, avg_mb in [("recommended_5mb", 5.0), ("balanced_8mb", 8.0), ("ceiling_40mb", 40.0)]:
        daily_upload_gb = (DAILY_SLOTS * avg_mb) / 1024.0
        monthly_upload_gb = daily_upload_gb * DAYS_PER_MONTH
        # Active storage assuming minimal 24h retention (1 cycle + 6h buffer = 1.25 days)
        peak_storage_gb = daily_upload_gb * 1.25
        # Minimum backend egress if 1 viewer/slot reads via HTTP fallback once (worst-case 100% fallback)
        min_monthly_http_egress_gb_1_viewer = monthly_upload_gb
        egress_100_viewers_tb = (monthly_upload_gb * 100) / 1024.0
        profiles.append({
            "profile": label,
            "avg_video_mb": avg_mb,
            "daily_upload_gb_full_cycle": round(daily_upload_gb, 2),
            "monthly_upload_gb_full_cycle": round(monthly_upload_gb, 2),
            "peak_active_storage_gb_1_25d": round(peak_storage_gb, 2),
            "monthly_egress_gb_at_1_http_read_per_slot": round(min_monthly_http_egress_gb_1_viewer, 2),
            "monthly_egress_tb_at_100_http_viewers_full_cycle": round(egress_100_viewers_tb, 2),
            "fits_supabase_free_1gb_storage": peak_storage_gb <= 1.0,
            "fits_supabase_free_5gb_egress": min_monthly_http_egress_gb_1_viewer <= 5.0,
        })

    out = {
        "repo_inventory": repo_stats,
        "daily_slots": DAILY_SLOTS,
        "profiles": profiles,
        "key_finding": (
            "Raising max upload size to 40 MiB increases worst-case storage & egress by 5x versus 8 MiB "
            "and 8x versus 5 MiB. Even at 5 MiB/slot, a 100% full 1,437-slot cycle exceeds Supabase Free "
            "storage (1 GB) and Free egress (5 GB/mo) unless real occupancy is far lower or P2P absorbs most reads."
        ),
    }
    out_dir = os.path.join(os.path.dirname(__file__), "..", "results")
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "storage_analysis_results.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
