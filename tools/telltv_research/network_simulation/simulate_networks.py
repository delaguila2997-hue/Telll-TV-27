#!/usr/bin/env python3
"""
Mathematical network & bandwidth simulation for 100 / 1,000 / 10,000 / 100,000
concurrent viewers comparing HTTP-only, Hybrid HTTP+P2P (with realistic NAT/churn),
and P2P-only across 8 MiB and 40 MiB 60-second video slots.
"""
from __future__ import annotations

import json
import os

VIEWER_TIERS = [100, 1_000, 10_000, 100_000]
SECONDS_PER_SLOT = 60.0
BYTES_PER_MB = 1024 * 1024


def calc_tier(viewers: int, video_mb: float, p2p_offload_ratio: float, signaling_kbps_per_peer: float = 2.0) -> dict:
    total_video_bytes_per_min = viewers * video_mb * BYTES_PER_MB
    origin_bytes_per_min = total_video_bytes_per_min * (1.0 - p2p_offload_ratio)
    origin_gb_per_hour = (origin_bytes_per_min * 60.0) / (1024 ** 3)
    origin_mbps = (origin_bytes_per_min * 8.0) / SECONDS_PER_SLOT / 1_000_000.0
    signaling_mbps = (viewers * signaling_kbps_per_peer) / 1000.0
    return {
        "viewers": viewers,
        "video_mb": video_mb,
        "p2p_offload_ratio": p2p_offload_ratio,
        "origin_mbps_sustained": round(origin_mbps, 2),
        "origin_gb_per_hour": round(origin_gb_per_hour, 2),
        "ws_signaling_mbps_est": round(signaling_mbps, 2),
        "single_node_ws_feasible_approx": viewers <= 10_000,
    }


def main() -> None:
    scenarios = {
        "http_only_8mb": [calc_tier(v, 8.0, 0.0, 0.0) for v in VIEWER_TIERS],
        "http_only_40mb": [calc_tier(v, 40.0, 0.0, 0.0) for v in VIEWER_TIERS],
        # Conservative realistic mobile NAT/CGNAT offload = 45% P2P, 55% HTTP fallback
        "hybrid_45pct_p2p_8mb": [calc_tier(v, 8.0, 0.45, 2.0) for v in VIEWER_TIERS],
        "hybrid_45pct_p2p_40mb": [calc_tier(v, 40.0, 0.45, 2.0) for v in VIEWER_TIERS],
        # Optimistic desktop/Wi-Fi swarm offload = 75% P2P, 25% HTTP fallback
        "hybrid_75pct_p2p_8mb": [calc_tier(v, 8.0, 0.75, 2.0) for v in VIEWER_TIERS],
        # Strict P2P-only (0 origin video bytes when swarm holds; FAILS completely if no seed or symmetric NAT)
        "p2p_only_theoretical_8mb": [calc_tier(v, 8.0, 1.0, 2.0) for v in VIEWER_TIERS],
    }

    report = {
        "assumptions": [
            "Simulation only — NOT live load-test measurements.",
            "Assumes 100% continuous viewing of 60-second slots at stated average file size.",
            "Hybrid P2P offload depends strongly on mobile symmetric NAT/CGNAT (STUN-only without TURN typically achieves 30-60% direct mesh on mixed mobile networks).",
            "Single Express/SQLite Node.js process can hold signaling WS comfortably up to ~5,000-10,000 peers depending on RAM/ulimit; 50k-100k requires horizontal sharding/Redis pubsub.",
        ],
        "scenarios": scenarios,
    }
    out_dir = os.path.join(os.path.dirname(__file__), "..", "results")
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "network_simulation_results.json"), "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
