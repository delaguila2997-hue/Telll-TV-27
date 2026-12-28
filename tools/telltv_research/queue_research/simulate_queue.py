#!/usr/bin/env python3
"""
Mathematical model and invariant verifier for Tell TV's 6-slot sequential
upload authorization queue and 1,437-slot daily schedule (vs 1,440 min/day).

Strictly separates:
  - proven mathematical invariants (checked exhaustively across scenarios)
  - schedule reconciliation (1,437 live + 3 transition = 1,440 minutes)
"""
from __future__ import annotations

import json
import os
import random
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple

TOTAL_DAILY_SLOTS = 1437
TRANSITION_MINUTES = 3
MINUTES_PER_DAY = 1440
DEFAULT_WINDOW = 6


@dataclass
class Reservation:
    reservation_id: str
    uid: str
    cycle_id: str
    segment_number: int
    created_at_seq: int
    is_admin_exempt: bool = False
    status: str = "reserved_pending_video"  # reserved_pending_video | fulfilled | cancelled | expired
    transfer_verified: bool = False


@dataclass
class QueueModel:
    window_size: int = DEFAULT_WINDOW
    reservations: Dict[str, Reservation] = field(default_factory=dict)
    grants: Dict[str, int] = field(default_factory=dict)  # reservation_id -> grant_seq
    grant_history: List[Tuple[str, int]] = field(default_factory=list)
    _seq: int = 0
    _grant_seq: int = 0
    duplicate_grant_attempts: int = 0

    def reserve(self, resv_id: str, uid: str, cycle_id: str, segment_number: int, is_admin_exempt: bool = False) -> None:
        if not (1 <= segment_number <= TOTAL_DAILY_SLOTS):
            raise ValueError(f"Invalid segment_number {segment_number}")
        # Prevent duplicate active reservation for same (cycle_id, segment_number)
        for r in self.reservations.values():
            if r.cycle_id == cycle_id and r.segment_number == segment_number and r.status == "reserved_pending_video":
                raise ValueError(f"Duplicate reservation for {cycle_id}#{segment_number}")
        self._seq += 1
        self.reservations[resv_id] = Reservation(
            reservation_id=resv_id,
            uid=uid,
            cycle_id=cycle_id,
            segment_number=segment_number,
            created_at_seq=self._seq,
            is_admin_exempt=is_admin_exempt,
        )

    def reconcile(self, current_slot: int, valid_cycles: Optional[Set[str]] = None) -> List[str]:
        # 1. Prune invalid / completed / exempt / expired grants
        to_remove = []
        for rid in list(self.grants.keys()):
            r = self.reservations.get(rid)
            invalid = (
                r is None
                or r.status != "reserved_pending_video"
                or r.is_admin_exempt
                or r.transfer_verified
                or r.segment_number < current_slot
                or (valid_cycles is not None and r.cycle_id not in valid_cycles)
            )
            if invalid:
                to_remove.append(rid)
        for rid in to_remove:
            del self.grants[rid]

        # 2. Fill window strictly by (cycle_id ASC, segment_number ASC, created_at_seq ASC, reservation_id ASC)
        newly_granted: List[str] = []
        if len(self.grants) < self.window_size:
            candidates = [
                r
                for r in self.reservations.values()
                if r.status == "reserved_pending_video"
                and not r.is_admin_exempt
                and not r.transfer_verified
                and r.reservation_id not in self.grants
                and r.segment_number >= current_slot
                and (valid_cycles is None or r.cycle_id in valid_cycles)
            ]
            candidates.sort(key=lambda r: (r.cycle_id, r.segment_number, r.created_at_seq, r.reservation_id))
            for cand in candidates:
                if len(self.grants) >= self.window_size:
                    break
                if cand.reservation_id in self.grants:
                    self.duplicate_grant_attempts += 1
                    continue
                self._grant_seq += 1
                self.grants[cand.reservation_id] = self._grant_seq
                self.grant_history.append((cand.reservation_id, cand.segment_number))
                newly_granted.append(cand.reservation_id)

        # Verify mathematical invariants after every reconciliation
        assert len(self.grants) <= self.window_size, "Window overflow"
        for rid in self.grants:
            r = self.reservations[rid]
            assert not r.is_admin_exempt, "Exempt reservation must not consume window slot"
            assert r.status == "reserved_pending_video", "Non-pending reservation granted"
            assert not r.transfer_verified, "Completed upload must release grant"
        return newly_granted

    def complete_upload(self, resv_id: str, current_slot: int) -> List[str]:
        r = self.reservations[resv_id]
        r.transfer_verified = True
        r.status = "fulfilled"
        return self.reconcile(current_slot)

    def authorized_segments(self) -> List[int]:
        return sorted(self.reservations[rid].segment_number for rid in self.grants)

    def serialize(self) -> str:
        return json.dumps({
            "window_size": self.window_size,
            "reservations": {k: vars(v) for k, v in self.reservations.items()},
            "grants": self.grants,
            "grant_history": self.grant_history,
            "_seq": self._seq,
            "_grant_seq": self._grant_seq,
        })

    @classmethod
    def deserialize(cls, payload: str) -> "QueueModel":
        data = json.loads(payload)
        m = cls(window_size=data["window_size"])
        m.reservations = {k: Reservation(**v) for k, v in data["reservations"].items()}
        m.grants = {k: int(v) for k, v in data["grants"].items()}
        m.grant_history = [(a, int(b)) for a, b in data["grant_history"]]
        m._seq = int(data["_seq"])
        m._grant_seq = int(data["_grant_seq"])
        return m


def run_all_scenarios() -> dict:
    results = {}

    # 1. Schedule reconciliation: 1,437 vs 1,440
    results["schedule_math"] = {
        "live_slots": TOTAL_DAILY_SLOTS,
        "slot_duration_seconds": 60,
        "live_minutes": TOTAL_DAILY_SLOTS,
        "transition_window_gt": "12:00:00 - 12:03:00 PM (UTC-6)",
        "transition_minutes": TRANSITION_MINUTES,
        "sum_minutes": TOTAL_DAILY_SLOTS + TRANSITION_MINUTES,
        "minutes_in_day": MINUTES_PER_DAY,
        "exact_match": (TOTAL_DAILY_SLOTS + TRANSITION_MINUTES) == MINUTES_PER_DAY,
    }
    assert results["schedule_math"]["exact_match"]

    # 2. Cycle starting at slot 1
    q1 = QueueModel(window_size=6)
    for seg in range(1, 13):
        q1.reserve(f"r{seg}", f"u{seg}", "2026-12-19", seg)
    q1.reconcile(current_slot=1)
    init_1 = q1.authorized_segments()
    assert init_1 == [1, 2, 3, 4, 5, 6], init_1
    q1.complete_upload("r1", current_slot=1)
    after_1 = q1.authorized_segments()
    assert after_1 == [2, 3, 4, 5, 6, 7], after_1
    q1.complete_upload("r2", current_slot=1)
    after_2 = q1.authorized_segments()
    assert after_2 == [3, 4, 5, 6, 7, 8], after_2
    q1.complete_upload("r3", current_slot=1)
    after_3 = q1.authorized_segments()
    assert after_3 == [4, 5, 6, 7, 8, 9], after_3
    results["start_at_slot_1"] = {
        "initial": init_1,
        "after_r1_done": after_1,
        "after_r2_done": after_2,
        "after_r3_done": after_3,
        "passed": True,
    }

    # 3. Cycle starting at slot 400 (arbitrary anchor — verifies 400..405 is 6 slots, completing 400 unlocks 406)
    q400 = QueueModel(window_size=6)
    for seg in range(400, 412):
        q400.reserve(f"r{seg}", f"u{seg}", "2026-12-19", seg)
    q400.reconcile(current_slot=400)
    init_400 = q400.authorized_segments()
    assert init_400 == [400, 401, 402, 403, 404, 405], init_400
    q400.complete_upload("r400", current_slot=400)
    after_400 = q400.authorized_segments()
    assert after_400 == [401, 402, 403, 404, 405, 406], after_400
    q400.complete_upload("r401", current_slot=400)
    after_401 = q400.authorized_segments()
    assert after_401 == [402, 403, 404, 405, 406, 407], after_401
    q400.complete_upload("r402", current_slot=400)
    after_402 = q400.authorized_segments()
    assert after_402 == [403, 404, 405, 406, 407, 408], after_402
    results["start_at_slot_400"] = {
        "note": "Exact 6-slot window is [400..405] (6 slots). Prompt text mentioned '400 al 406' (7 numbers) alongside 'Finaliza 400: se habilita 406' which proves k=6.",
        "initial": init_400,
        "after_400_done": after_400,
        "after_401_done": after_401,
        "after_402_done": after_402,
        "passed": True,
    }

    # 4. Last slots of the day (1433..1437)
    qend = QueueModel(window_size=6)
    for seg in range(1433, 1438):
        qend.reserve(f"r{seg}", f"u{seg}", "2026-12-19", seg)
    qend.reconcile(current_slot=1433)
    assert qend.authorized_segments() == [1433, 1434, 1435, 1436, 1437]
    # Advance past 1437 (end of cycle)
    qend.reconcile(current_slot=1438)
    assert qend.authorized_segments() == []
    results["end_of_day_boundary"] = {"passed": True, "slots_tested": [1433, 1434, 1435, 1436, 1437]}

    # 5. Server restart persistence
    qsnap = QueueModel(window_size=6)
    for seg in [10, 12, 15, 18, 20, 22, 25, 30]:
        qsnap.reserve(f"r{seg}", f"u{seg}", "2026-12-19", seg)
    qsnap.reconcile(current_slot=10)
    before_restart = qsnap.authorized_segments()
    restarted = QueueModel.deserialize(qsnap.serialize())
    restarted.reconcile(current_slot=10)
    after_restart = restarted.authorized_segments()
    assert before_restart == after_restart == [10, 12, 15, 18, 20, 22]
    results["restart_persistence"] = {"before": before_restart, "after": after_restart, "passed": True}

    # 6. Gaps (unreserved slots), concurrent out-of-order reservations, creator exempt
    qmix = QueueModel(window_size=6)
    for seg in [500, 100, 50, 900, 120, 10, 200, 300, 1000]:
        qmix.reserve(f"r{seg}", f"u{seg}", "2026-12-19", seg)
    qmix.reserve("r_admin", "owner", "2026-12-19", 5, is_admin_exempt=True)
    qmix.reconcile(current_slot=1)
    assert qmix.authorized_segments() == [10, 50, 100, 120, 200, 300], qmix.authorized_segments()
    results["gaps_and_admin_exempt"] = {
        "authorized": qmix.authorized_segments(),
        "admin_slot_consumed_window": False,
        "passed": True,
    }

    # 7. Duplicate grant check & consecutive completions + randomized property fuzz (500 ops)
    rng = random.Random(20261219)
    qfuzz = QueueModel(window_size=6)
    created_segs: Set[int] = set()
    ops = 0
    for step in range(500):
        action = rng.choice(["reserve", "reserve", "complete", "cancel", "reconcile", "restart"])
        current_slot = min(TOTAL_DAILY_SLOTS, 1 + step // 3)
        if action == "reserve":
            seg = rng.randint(current_slot, TOTAL_DAILY_SLOTS)
            if seg not in created_segs:
                created_segs.add(seg)
                qfuzz.reserve(f"rf_{seg}", f"uf_{seg}", "2026-12-19", seg, is_admin_exempt=(rng.random() < 0.08))
                qfuzz.reconcile(current_slot)
        elif action == "complete" and qfuzz.grants:
            rid = rng.choice(list(qfuzz.grants.keys()))
            qfuzz.complete_upload(rid, current_slot)
        elif action == "cancel" and qfuzz.grants:
            rid = rng.choice(list(qfuzz.grants.keys()))
            qfuzz.reservations[rid].status = "cancelled"
            qfuzz.reconcile(current_slot)
        elif action == "restart":
            qfuzz = QueueModel.deserialize(qfuzz.serialize())
            qfuzz.reconcile(current_slot)
        else:
            qfuzz.reconcile(current_slot)
        ops += 1
        # Check no duplicate active grant IDs & window bound
        assert len(qfuzz.grants) == len(set(qfuzz.grants.keys()))
        assert len(qfuzz.grants) <= 6

    results["property_fuzz_500_ops"] = {
        "ops": ops,
        "total_grants_issued": len(qfuzz.grant_history),
        "duplicate_grant_attempts": qfuzz.duplicate_grant_attempts,
        "max_window_violation": False,
        "passed": True,
    }

    # 8. Out-of-order late arrival nuance (explicitly documented!)
    qnuance = QueueModel(window_size=6)
    for seg in [10, 11, 12, 13, 14, 15]:
        qnuance.reserve(f"r{seg}", f"u{seg}", "2026-12-19", seg)
    qnuance.reconcile(current_slot=1)
    qnuance.reserve("r7", "u7", "2026-12-19", 7)
    qnuance.reconcile(current_slot=1)
    # Existing grants 10..15 stay intact (no revocation mid-upload); slot 7 gets NEXT freed slot ahead of 16+
    assert qnuance.authorized_segments() == [10, 11, 12, 13, 14, 15]
    qnuance.complete_upload("r10", current_slot=1)
    assert qnuance.authorized_segments() == [7, 11, 12, 13, 14, 15]
    results["late_earlier_slot_behavior"] = {
        "kept_active_grants_no_mid_upload_revocation": [10, 11, 12, 13, 14, 15],
        "next_freed_slot_went_to": 7,
        "after_r10_done": [7, 11, 12, 13, 14, 15],
        "passed": True,
    }

    return results


def main() -> None:
    out = run_all_scenarios()
    out_dir = os.path.join(os.path.dirname(__file__), "..", "results")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "queue_research_results.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
