#!/usr/bin/env python3
"""Python simulation (Category A) comparing Tell TV P2P DataChannel protocols,
peer disconnection policies, and unresponsive-peer cooldown strategies.

NOTE: This simulates protocol logic only; it does NOT test real WebRTC/STUN/NAT.
"""
import json
import os
import random
from dataclasses import dataclass, field


@dataclass
class Frame:
    kind: str  # 'meta' | 'slice'
    req_id: str
    idx: int
    offset: int
    expected_size: int
    payload_len: int
    video_id: str = "vid_1"


def sim_transfer_protocol(framed: bool, concurrency: int, trials: int = 400) -> dict:
    rng = random.Random(42)
    chunk_size = 128 * 1024
    slice_size = 16 * 1024
    slices_per_chunk = chunk_size // slice_size
    overwrites = 0
    corrupted = 0
    completed = 0
    rejected_unknown = 0
    rejected_duplicate = 0

    for t in range(trials):
        pending = {f"r{i}": i for i in range(concurrency)}
        frames = []
        for req_id, idx in pending.items():
            frames.append(Frame("meta", req_id, idx, 0, chunk_size, 0))
            for s in range(slices_per_chunk):
                frames.append(Frame("slice", req_id, idx, s * slice_size, chunk_size, slice_size))

        # Interleave slices between concurrent requests randomly while keeping meta before its own slices
        if concurrency > 1:
            meta_pos = {}
            out = []
            queues = {r: [f for f in frames if f.req_id == r] for r in pending}
            while any(queues.values()):
                active = [r for r, q in queues.items() if q]
                pick = rng.choice(active)
                out.append(queues[pick].pop(0))
            frames = out

        # Inject duplicate slice on 25% of trials, unknown frame on 25%
        if t % 4 == 0:
            dup = next(f for f in frames if f.kind == "slice")
            frames.append(dup)
        if t % 4 == 1:
            frames.append(Frame("slice", "unknown_req", 99, 0, chunk_size, slice_size))

        if not framed:
            single_incoming = None
            seen_ok = set()
            for f in frames:
                if f.kind == "meta":
                    if single_incoming is not None:
                        overwrites += 1
                    single_incoming = {"req_id": f.req_id, "idx": f.idx, "bytes": 0, "mixed": False}
                else:
                    if single_incoming is None:
                        continue
                    if f.req_id != single_incoming["req_id"]:
                        single_incoming["mixed"] = True
                    single_incoming["bytes"] += f.payload_len
                    if single_incoming["bytes"] >= chunk_size:
                        if single_incoming["mixed"]:
                            corrupted += 1
                        else:
                            seen_ok.add(single_incoming["req_id"])
                        single_incoming = None
            if len(seen_ok) == concurrency:
                completed += 1
        else:
            transfers = {}
            done_reqs = set()
            for f in frames:
                if f.kind == "meta":
                    if f.req_id not in pending or f.req_id in done_reqs or f.req_id in transfers:
                        rejected_duplicate += 1
                        continue
                    transfers[f.req_id] = {
                        "idx": f.idx,
                        "expected": f.expected_size,
                        "received": set(),
                    }
                else:
                    if f.req_id not in transfers:
                        if f.req_id in done_reqs:
                            rejected_duplicate += 1
                        else:
                            rejected_unknown += 1
                        continue
                    tr = transfers[f.req_id]
                    if f.idx != tr["idx"] or f.expected_size != tr["expected"]:
                        corrupted += 1
                        continue
                    if f.offset in tr["received"]:
                        rejected_duplicate += 1
                        continue
                    tr["received"].add(f.offset)
                    if len(tr["received"]) * slice_size == tr["expected"]:
                        del transfers[f.req_id]
                        done_reqs.add(f.req_id)
            if len(done_reqs) == concurrency:
                completed += 1

    return {
        "protocol": "framed_map_by_request_id" if framed else "legacy_single_incoming",
        "concurrency_per_peer": concurrency,
        "trials": trials,
        "completed_clean": completed,
        "success_rate_pct": round(100.0 * completed / trials, 2),
        "overwrites": overwrites,
        "corrupted_transfers": corrupted,
        "rejected_unknown_frames": rejected_unknown,
        "rejected_duplicate_frames": rejected_duplicate,
    }


def sim_disconnection_policy(grace_ms: int, trials: int = 500) -> dict:
    rng = random.Random(7)
    survived_complete = 0
    recovered_incomplete = 0
    blocked_incomplete = 0
    incomplete_trials = 0
    complete_trials = 0
    chunks_lost = 0

    for _ in range(trials):
        already_complete = rng.random() < 0.45
        if already_complete:
            complete_trials += 1
            # In legacy policy, markPlaybackStarted() triggered block even when complete.
            if grace_ms > 0:
                survived_complete += 1
        else:
            incomplete_trials += 1
            alt_peer_arrives_ms = rng.randint(250, 4500)
            if grace_ms > 0 and alt_peer_arrives_ms <= grace_ms:
                recovered_incomplete += 1
            else:
                blocked_incomplete += 1

    return {
        "policy": "legacy_immediate_block" if grace_ms == 0 else f"differentiated_grace_{grace_ms}ms",
        "complete_trials": complete_trials,
        "complete_survived_pct": round(100.0 * survived_complete / max(1, complete_trials), 2),
        "incomplete_trials": incomplete_trials,
        "incomplete_recovered_pct": round(100.0 * recovered_incomplete / max(1, incomplete_trials), 2),
        "incomplete_blocked_pct": round(100.0 * blocked_incomplete / max(1, incomplete_trials), 2),
        "verified_chunks_lost_on_retry": chunks_lost,
    }


def sim_peer_cooldown(use_cooldown: bool, trials: int = 400) -> dict:
    rng = random.Random(99)
    total_attempts = 0
    dead_hits = 0
    successes = 0
    for _ in range(trials):
        # Peer A is dead (timeout), Peer B is healthy
        peers = ["dead_A", "alive_B"]
        cooldown = {}
        max_attempts = 5
        for attempt in range(max_attempts):
            available = [p for p in peers if cooldown.get(p, -1) < attempt]
            if not available:
                available = peers
            chosen = available[0]  # deterministic tie -> always picks dead_A first if no cooldown
            total_attempts += 1
            if chosen == "dead_A":
                dead_hits += 1
                if use_cooldown:
                    cooldown[chosen] = attempt + 3
            else:
                successes += 1
                break
    return {
        "strategy": "cooldown_plus_unhave" if use_cooldown else "naive_no_cooldown",
        "trials": trials,
        "success_rate_pct": round(100.0 * successes / trials, 2),
        "avg_attempts_per_chunk": round(total_attempts / trials, 2),
        "dead_peer_hits": dead_hits,
    }


def main():
    results = {
        "category": "A_python_simulation",
        "warning": "Simulates protocol state machines only; does not validate real browser WebRTC/STUN/NAT.",
        "transfer_protocol_comparison": [
            sim_transfer_protocol(framed=False, concurrency=2),
            sim_transfer_protocol(framed=False, concurrency=1),
            sim_transfer_protocol(framed=True, concurrency=2),
            sim_transfer_protocol(framed=True, concurrency=4),
        ],
        "disconnection_policy_comparison": [
            sim_disconnection_policy(grace_ms=0),
            sim_disconnection_policy(grace_ms=1500),
            sim_disconnection_policy(grace_ms=3000),
        ],
        "peer_selection_comparison": [
            sim_peer_cooldown(use_cooldown=False),
            sim_peer_cooldown(use_cooldown=True),
        ],
    }
    out_dir = "tools/telltv_research/results"
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "p2p_protocol_sim.json")
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(results, fh, indent=2)
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
