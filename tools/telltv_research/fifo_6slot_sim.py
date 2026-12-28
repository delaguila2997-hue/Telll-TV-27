#!/usr/bin/env python3
"""
Simulación independiente del sistema FIFO estricto de 6 plazas consecutivas para Tell TV.

Regla fundamental:
    authorized(turn) = (turn >= last_completed_turn + 1) AND (turn <= min(1437, last_completed_turn + 6))

Donde `last_completed_turn` avanza ÚNICAMENTE según el reloj oficial del servidor
(end_epoch_ms <= server_now_ms), nunca por subidas, compresiones o publicaciones anticipadas.
"""

from __future__ import annotations

import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

TOTAL_DAILY_SEGMENTS = 1437
WINDOW_SIZE = 6
SLOT_DURATION_MS = 60_000
CYCLE_START_EPOCH_MS = 1_766_253_780_000  # 2025-12-20 12:03:00 GT (UTC-6)


@dataclass
class SimEvent:
    kind: str
    cycle_id: str
    turn: int
    last_completed: int
    window: List[int]
    detail: str = ""


class StrictFifoWindowModel:
    """Modelo atómico persistible equivalente al diseño SQLite en server-db.ts."""

    def __init__(self, state_path: Optional[Path] = None) -> None:
        self._lock = threading.Lock()
        self._state_path = state_path
        self.state_by_cycle: Dict[str, int] = {}
        self.notified: Set[Tuple[str, int]] = set()
        self.notifications_log: List[Dict[str, object]] = []
        self.max_authorized_seen = 0
        self.violations: List[str] = []
        if self._state_path and self._state_path.exists():
            self._load()

    def _persist(self) -> None:
        if not self._state_path:
            return
        self._state_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "state_by_cycle": self.state_by_cycle,
            "notified": [[c, t] for c, t in sorted(self.notified)],
            "notifications_log": self.notifications_log,
        }
        tmp = self._state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp, self._state_path)

    def _load(self) -> None:
        assert self._state_path is not None
        raw = json.loads(self._state_path.read_text(encoding="utf-8"))
        self.state_by_cycle = {k: int(v) for k, v in raw.get("state_by_cycle", {}).items()}
        self.notified = {(str(c), int(t)) for c, t in raw.get("notified", [])}
        self.notifications_log = list(raw.get("notifications_log", []))

    @staticmethod
    def compute_completed_by_clock(cycle_start_ms: int, server_now_ms: int) -> int:
        if server_now_ms < cycle_start_ms + SLOT_DURATION_MS:
            return 0
        elapsed = server_now_ms - cycle_start_ms
        return max(0, min(TOTAL_DAILY_SEGMENTS, elapsed // SLOT_DURATION_MS))

    def reconcile(self, cycle_id: str, cycle_start_ms: int, server_now_ms: int) -> Tuple[int, List[int], List[int]]:
        with self._lock:
            stored = self.state_by_cycle.get(cycle_id, 0)
            clock_completed = self.compute_completed_by_clock(cycle_start_ms, server_now_ms)
            last_completed = max(stored, clock_completed)
            self.state_by_cycle[cycle_id] = last_completed

            win_start = last_completed + 1
            win_end = min(TOTAL_DAILY_SEGMENTS, last_completed + WINDOW_SIZE)
            window = list(range(win_start, win_end + 1)) if win_start <= win_end else []

            # Verificar invariantes estrictas
            if len(window) > WINDOW_SIZE:
                self.violations.append(f"Window > {WINDOW_SIZE}: {window}")
            if window != list(range(win_start, win_end + 1)) if win_start <= win_end else window != []:
                self.violations.append(f"Non-consecutive window: {window}")
            if len(window) > self.max_authorized_seen:
                self.max_authorized_seen = len(window)

            newly_notified: List[int] = []
            for turn in window:
                key = (cycle_id, turn)
                if key not in self.notified:
                    self.notified.add(key)
                    newly_notified.append(turn)
                    self.notifications_log.append({
                        "cycle_id": cycle_id,
                        "turn": turn,
                        "message": "¡Ya puedes subir tu video! Tu turno está habilitado.",
                    })

            if last_completed != stored or newly_notified:
                self._persist()
            return last_completed, window, newly_notified

    def is_authorized(self, cycle_id: str, turn: int, cycle_start_ms: int, server_now_ms: int) -> bool:
        if turn < 1 or turn > TOTAL_DAILY_SEGMENTS:
            return False
        last_completed, window, _ = self.reconcile(cycle_id, cycle_start_ms, server_now_ms)
        expected = (turn >= last_completed + 1) and (turn <= min(TOTAL_DAILY_SEGMENTS, last_completed + WINDOW_SIZE))
        actual = turn in window
        if expected != actual:
            self.violations.append(f"Formula mismatch turn={turn} last_completed={last_completed}")
        return actual

    def attempt_early_upload_completion(self, cycle_id: str, turn: int, cycle_start_ms: int, server_now_ms: int) -> bool:
        """Un video subido anticipadamente NO debe mover la ventana."""
        before = self.state_by_cycle.get(cycle_id, 0)
        ok = self.is_authorized(cycle_id, turn, cycle_start_ms, server_now_ms)
        after = self.state_by_cycle.get(cycle_id, 0)
        if before != after:
            self.violations.append(f"Early upload mutated last_completed: {before} -> {after}")
        return ok


def run_simulation() -> Dict[str, object]:
    results_dir = Path("tools/telltv_research/results")
    results_dir.mkdir(parents=True, exist_ok=True)
    state_file = results_dir / "_sim_fifo_state.json"
    if state_file.exists():
        state_file.unlink()

    model = StrictFifoWindowModel(state_path=state_file)
    cycle_a = "2026-12-20"
    start_a = CYCLE_START_EPOCH_MS
    checkpoints: Dict[str, Dict[str, object]] = {}
    blocked_attempts = 0
    allowed_attempts = 0
    double_completion_checks = 0
    restart_checks = 0
    concurrent_checks = 0
    early_upload_checks = 0

    # 1. Progresión completa 0..1437
    for completed in range(0, TOTAL_DAILY_SEGMENTS + 1):
        now_ms = start_a + completed * SLOT_DURATION_MS + (5_000 if completed < TOTAL_DAILY_SEGMENTS else 0)
        last_c, window, newly = model.reconcile(cycle_a, start_a, now_ms)
        assert last_c == completed, f"Expected {completed}, got {last_c}"
        assert len(window) <= WINDOW_SIZE, f"Invariant broken: {len(window)}"

        # Doble finalización idempotente del mismo turno
        last_c2, window2, newly2 = model.reconcile(cycle_a, start_a, now_ms)
        assert last_c2 == last_c and window2 == window and newly2 == [], "Double completion violated idempotency"
        double_completion_checks += 1

        # Verificar puntos clave exigidos por la misión
        if completed in (0, 1, 11, 201, 1431, 1437):
            checkpoints[f"after_turn_{completed}"] = {
                "last_completed_turn": last_c,
                "window": window,
                "newly_notified": newly,
            }

        # Intentos de subida anticipada (no deben avanzar la ventana)
        if window:
            first_open = window[0]
            assert model.attempt_early_upload_completion(cycle_a, first_open, start_a, now_ms) is True
            early_upload_checks += 1
            allowed_attempts += 1

        # Bloqueo estricto fuera de ventana
        outside_below = completed if completed >= 1 else None
        outside_above = last_c + WINDOW_SIZE + 1 if last_c + WINDOW_SIZE + 1 <= TOTAL_DAILY_SEGMENTS else None
        if outside_below is not None:
            assert model.is_authorized(cycle_a, outside_below, start_a, now_ms) is False
            blocked_attempts += 1
        if outside_above is not None:
            assert model.is_authorized(cycle_a, outside_above, start_a, now_ms) is False
            blocked_attempts += 1

        # Reinicios simulados del servidor (recarga desde disco)
        if completed in (1, 11, 201, 700, 1431):
            model = StrictFifoWindowModel(state_path=state_file)
            r_last, r_win, r_new = model.reconcile(cycle_a, start_a, now_ms)
            assert r_last == completed and r_win == window and r_new == [], "Restart changed window or double-notified"
            restart_checks += 1

        # Reconexiones concurrentes / finalizaciones simultáneas
        if completed in (5, 50, 201, 1000, 1431):
            with ThreadPoolExecutor(max_workers=8) as pool:
                outcomes = list(pool.map(lambda _: model.reconcile(cycle_a, start_a, now_ms), range(8)))
            for o_last, o_win, o_new in outcomes:
                assert o_last == completed and o_win == window and o_new == []
            concurrent_checks += 1

    # Verificar explícitamente los hitos exigidos: 1->7, 11->17, 201->207, 1431->1437
    assert checkpoints["after_turn_0"]["window"] == [1, 2, 3, 4, 5, 6]
    assert checkpoints["after_turn_1"]["window"] == [2, 3, 4, 5, 6, 7]
    assert checkpoints["after_turn_11"]["window"] == [12, 13, 14, 15, 16, 17]
    assert checkpoints["after_turn_201"]["window"] == [202, 203, 204, 205, 206, 207]
    assert checkpoints["after_turn_1431"]["window"] == [1432, 1433, 1434, 1435, 1436, 1437]
    assert checkpoints["after_turn_1437"]["window"] == []

    # Exactamente 1 notificación por turno en el ciclo completo (1..1437)
    cycle_a_notifs = [n for n in model.notifications_log if n["cycle_id"] == cycle_a]
    assert len(cycle_a_notifs) == TOTAL_DAILY_SEGMENTS, f"Expected 1437 notifs, got {len(cycle_a_notifs)}"

    # 2. Cambio de día / ciclo (nuevo ciclo inicia en last_completed=0 -> ventana 1..6)
    cycle_b = "2026-12-21"
    start_b = start_a + 86_400_000  # +24h
    b_last, b_win, b_new = model.reconcile(cycle_b, start_b, start_b + 1_000)
    assert b_last == 0
    assert b_win == [1, 2, 3, 4, 5, 6]
    assert b_new == [1, 2, 3, 4, 5, 6]
    # El ciclo anterior sigue en 1437 sin retroceder
    assert model.state_by_cycle[cycle_a] == TOTAL_DAILY_SEGMENTS

    # Limpieza del archivo temporal de estado de simulación
    if state_file.exists():
        state_file.unlink()

    summary = {
        "ok": len(model.violations) == 0,
        "total_daily_segments": TOTAL_DAILY_SEGMENTS,
        "window_size": WINDOW_SIZE,
        "max_authorized_seen": model.max_authorized_seen,
        "invariant_le_6_held": model.max_authorized_seen <= 6,
        "violations": model.violations,
        "checkpoints": checkpoints,
        "day_rollover": {
            "previous_cycle": cycle_a,
            "previous_last_completed": model.state_by_cycle[cycle_a],
            "new_cycle": cycle_b,
            "new_last_completed": b_last,
            "new_window": b_win,
        },
        "counts": {
            "allowed_attempts": allowed_attempts,
            "blocked_attempts": blocked_attempts,
            "double_completion_checks": double_completion_checks,
            "early_upload_checks": early_upload_checks,
            "restart_checks": restart_checks,
            "concurrent_checks": concurrent_checks,
            "notifications_cycle_a": len(cycle_a_notifs),
        },
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }

    out_path = results_dir / "fifo_6slot_sim.json"
    out_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    return summary


if __name__ == "__main__":
    result = run_simulation()
    print(json.dumps(result, indent=2, ensure_ascii=False))
    if not result["ok"]:
        raise SystemExit(1)
