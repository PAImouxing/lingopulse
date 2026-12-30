"""Round-8 P0-1/P0-2 Server-Side OCR Queue & Budget Manager.

Design invariants:
- Shared request identity (reqId), optional replaceable regionKey, and monotonic deadline (budgetMs).
- Queued items that expire before execution start are evicted immediately (zero wasted CPU!).
- For any replaceable regionKey, a newer queued request immediately supersedes older queued requests.
- Bounded concurrency; non-interruptible in-flight OCR calls are NEVER killed just to clear a single
  timed-out frame. Late completions are tagged `late: true` and tracked honestly in telemetry.
- Records real in-flight count, queue wait time, and exhaustion recovery duration.
"""
from __future__ import annotations

import collections
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable


@dataclass
class _OcrTask:
    req_id: Any
    tiles: list[dict[str, Any]]
    region_key: str
    budget_ms: float
    enqueued_mono: float
    deadline_mono: float
    done_event: threading.Event = field(default_factory=threading.Event)
    result: dict[str, Any] | None = None
    cancelled: bool = False


class OcrQueueManager:
    """Bounded, budget-aware, region-coalescing OCR dispatcher."""

    def __init__(
        self,
        executor_fn: Callable[[list[dict[str, Any]], Any], dict[str, Any]],
        max_concurrency: int = 1,
        max_queue: int = 16,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._executor_fn = executor_fn
        self._max_concurrency = max(1, int(max_concurrency))
        self._max_queue = max(2, int(max_queue))
        self._clock = clock

        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._queue: collections.deque[_OcrTask] = collections.deque()
        self._in_flight = 0
        self._closed = False
        self._exhausted_since: float | None = None

        self.stats: dict[str, Any] = {
            "submitted": 0,
            "completed": 0,
            "late_completed": 0,
            "queue_expired": 0,
            "superseded": 0,
            "cancelled": 0,
            "overflow_dropped": 0,
            "errors": 0,
            "max_in_flight": 0,
            "max_queue_depth": 0,
            "wait_ms_sum": 0.0,
            "wait_ms_max": 0.0,
            "wait_count": 0,
            "exec_ms_sum": 0.0,
            "exec_ms_max": 0.0,
            "exhausted_events": 0,
            "last_exhausted_recovery_ms": 0.0,
            "max_exhausted_recovery_ms": 0.0,
        }

        self._workers: list[threading.Thread] = []
        for idx in range(self._max_concurrency):
            t = threading.Thread(target=self._worker_loop, name=f"ocr-q-{idx}", daemon=True)
            t.start()
            self._workers.append(t)

    def _update_exhausted_locked(self, now: float) -> None:
        if self._in_flight >= self._max_concurrency:
            if self._exhausted_since is None:
                self._exhausted_since = now
                self.stats["exhausted_events"] += 1
        elif self._exhausted_since is not None:
            rec_ms = round(max(0.0, (now - self._exhausted_since) * 1000.0), 1)
            if rec_ms > 0.0:
                self.stats["last_exhausted_recovery_ms"] = rec_ms
            if rec_ms > self.stats["max_exhausted_recovery_ms"]:
                self.stats["max_exhausted_recovery_ms"] = rec_ms
            self._exhausted_since = None

    def _evict_expired_locked(self, now: float) -> None:
        kept: collections.deque[_OcrTask] = collections.deque()
        while self._queue:
            task = self._queue.popleft()
            if task.cancelled:
                task.result = {"reqId": task.req_id, "fallback": True, "cancelled": True}
                task.done_event.set()
                continue
            if now >= task.deadline_mono:
                self.stats["queue_expired"] += 1
                task.result = {
                    "reqId": task.req_id,
                    "fallback": True,
                    "timeout": True,
                    "expiredInQueue": True,
                    "reason": "queue_budget_expired",
                }
                task.done_event.set()
                continue
            kept.append(task)
        self._queue = kept

    def _worker_loop(self) -> None:
        while True:
            with self._cond:
                while not self._closed:
                    now = self._clock()
                    self._evict_expired_locked(now)
                    if self._queue:
                        break
                    self._cond.wait(timeout=0.05)
                if self._closed and not self._queue:
                    return
                now = self._clock()
                self._evict_expired_locked(now)
                if not self._queue:
                    continue
                task = self._queue.popleft()
                wait_ms = max(0.0, (now - task.enqueued_mono) * 1000.0)
                self.stats["wait_ms_sum"] += wait_ms
                self.stats["wait_count"] += 1
                if wait_ms > self.stats["wait_ms_max"]:
                    self.stats["wait_ms_max"] = round(wait_ms, 1)
                self._in_flight += 1
                if self._in_flight > self.stats["max_in_flight"]:
                    self.stats["max_in_flight"] = self._in_flight
                self._update_exhausted_locked(now)

            t_exec0 = self._clock()
            try:
                res = self._executor_fn(task.tiles, task.req_id)
                if not isinstance(res, dict):
                    res = {"reqId": task.req_id, "fallback": True, "reason": "invalid_ocr_result"}
                elif task.req_id is not None and "reqId" not in res:
                    res["reqId"] = task.req_id
            except Exception as exc:
                res = {"reqId": task.req_id, "fallback": True, "reason": f"ocr_exec_error:{type(exc).__name__}"}
                with self._lock:
                    self.stats["errors"] += 1

            t_done = self._clock()
            exec_ms = max(0.0, (t_done - t_exec0) * 1000.0)
            is_late = t_done > task.deadline_mono
            if is_late:
                res = {**res, "late": True}
            res["queue_wait_ms"] = round(wait_ms, 1)
            res["ocr_exec_ms"] = round(exec_ms, 1)

            with self._cond:
                self._in_flight = max(0, self._in_flight - 1)
                self.stats["exec_ms_sum"] += exec_ms
                if exec_ms > self.stats["exec_ms_max"]:
                    self.stats["exec_ms_max"] = round(exec_ms, 1)
                if is_late:
                    self.stats["late_completed"] += 1
                else:
                    self.stats["completed"] += 1
                self._update_exhausted_locked(t_done)
                task.result = res
                task.done_event.set()
                self._cond.notify_all()

    def submit_and_wait(
        self,
        tiles: list[dict[str, Any]],
        req_id: Any = None,
        budget_ms: float = 10000.0,
        region_key: str = "",
    ) -> dict[str, Any]:
        budget = max(50.0, min(30000.0, float(budget_ms or 10000.0)))
        now = self._clock()
        task = _OcrTask(
            req_id=req_id,
            tiles=tiles,
            region_key=str(region_key or ""),
            budget_ms=budget,
            enqueued_mono=now,
            deadline_mono=now + budget / 1000.0,
        )
        with self._cond:
            if self._closed:
                return {"reqId": req_id, "fallback": True, "reason": "ocr_manager_closed"}
            self.stats["submitted"] += 1
            self._evict_expired_locked(now)

            # Replaceable region: supersede any older queued item for the exact same region_key
            if task.region_key:
                kept: collections.deque[_OcrTask] = collections.deque()
                while self._queue:
                    old = self._queue.popleft()
                    if old.region_key == task.region_key:
                        self.stats["superseded"] += 1
                        old.result = {"reqId": old.req_id, "fallback": True, "superseded": True}
                        old.done_event.set()
                    else:
                        kept.append(old)
                self._queue = kept

            # Bounded queue cap
            while len(self._queue) >= self._max_queue:
                victim = self._queue.popleft()
                self.stats["overflow_dropped"] += 1
                victim.result = {"reqId": victim.req_id, "fallback": True, "dropped": True, "reason": "ocr_queue_full"}
                victim.done_event.set()

            self._queue.append(task)
            if len(self._queue) > self.stats["max_queue_depth"]:
                self.stats["max_queue_depth"] = len(self._queue)
            self._cond.notify()

        # Wait up to budget + small grace for in-flight completion (or immediate queue eviction/supersede)
        wait_cap_s = (budget / 1000.0) + 0.05
        if task.done_event.wait(timeout=wait_cap_s):
            return task.result or {"reqId": req_id, "fallback": True, "reason": "empty_result"}

        # If still queued when caller wait expired, remove immediately
        with self._cond:
            if task in self._queue:
                self._queue.remove(task)
                self.stats["queue_expired"] += 1
                task.result = {"reqId": req_id, "fallback": True, "timeout": True, "expiredInQueue": True}
                task.done_event.set()
                return task.result
        # Otherwise it is currently executing (non-interruptible); return timeout cleanly WITHOUT killing worker!
        return {"reqId": req_id, "fallback": True, "timeout": True, "inFlight": True}

    def cancel_region(self, region_key: str) -> int:
        if not region_key:
            return 0
        removed = 0
        with self._cond:
            kept: collections.deque[_OcrTask] = collections.deque()
            while self._queue:
                old = self._queue.popleft()
                if old.region_key == region_key:
                    old.cancelled = True
                    self.stats["cancelled"] += 1
                    old.result = {"reqId": old.req_id, "fallback": True, "cancelled": True}
                    old.done_event.set()
                    removed += 1
                else:
                    kept.append(old)
            self._queue = kept
        return removed

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            wc = self.stats["wait_count"]
            cc = self.stats["completed"] + self.stats["late_completed"]
            return {
                **self.stats,
                "in_flight": self._in_flight,
                "queued": len(self._queue),
                "wait_ms_avg": round(self.stats["wait_ms_sum"] / wc, 1) if wc else 0.0,
                "exec_ms_avg": round(self.stats["exec_ms_sum"] / cc, 1) if cc else 0.0,
            }

    def shutdown(self, timeout_s: float = 3.0) -> bool:
        with self._cond:
            self._closed = True
            while self._queue:
                t = self._queue.popleft()
                t.result = {"reqId": t.req_id, "fallback": True, "reason": "shutdown"}
                t.done_event.set()
            self._cond.notify_all()
        deadline = time.monotonic() + max(0.1, float(timeout_s))
        for w in self._workers:
            rem = max(0.0, deadline - time.monotonic())
            w.join(timeout=rem)
        return all(not w.is_alive() for w in self._workers)
