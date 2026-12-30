"""Per-source bounded danmaku/live-chat scheduler with shared-result per-message dispatch.

Round-3 Fix #4 requirements:
- Bounded queues partitioned by source (e.g. twitch, youtube, ocr_chat, voice) so one bursty
  source cannot starve other sources or flood the GPU.
- Exact duplicate (source, lang, text, context) messages in-flight SHARE a single inference
  task, and the completed result is DISPATCHED individually to EVERY waiting message ID.
- Honest final state accounting for EVERY single input message (len(final_states) == input_total):
    shown_ok | cache_hit_dispatched | dedup_shared_dispatched | expired_in_queue |
    timed_out_infer | dropped_source_overflow | mt_error_fallback | omitted
- Never drops slow samples to artificially lower reported latency.
- Preserves original text whenever degraded/dropped/expired/timed_out/errored.
"""
from __future__ import annotations

import collections
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable


@dataclass
class MsgRecord:
    msg_id: int
    source: str
    text: str
    context: str
    arrived_at: float
    lang: str = "auto"
    final_state: str = "pending"
    delivered_text: str = ""
    latency_ms: float | None = None
    reason: str = ""


@dataclass
class SourceQueueState:
    max_depth: int
    items: collections.deque[tuple[tuple[str, str, str], MsgRecord]] = field(default_factory=collections.deque)
    peak_depth: int = 0
    dropped_overflow: int = 0
    enqueued_total: int = 0


class PerSourceBoundedScheduler:
    def __init__(
        self,
        infer_fn: Callable[[str, str, float], tuple[str, float, bool]],
        source_limits: dict[str, int] | None = None,
        default_source_limit: int = 16,
        global_max_depth: int = 32,
        queue_budget_ms: float = 1800.0,
        infer_timeout_s: float = 2.5,
        workers: int = 2,
    ) -> None:
        self.infer_fn = infer_fn
        self.source_limits = source_limits or {}
        self.default_source_limit = default_source_limit
        self.global_max_depth = global_max_depth
        self.queue_budget_ms = queue_budget_ms
        self.infer_timeout_s = infer_timeout_s
        self.workers = workers

        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._sources: dict[str, SourceQueueState] = {}
        self._rr_order: collections.deque[str] = collections.deque()
        self._in_flight: dict[tuple[str, str, str], list[MsgRecord]] = {}
        self._cache: dict[tuple[str, str, str], str] = {}
        self._records: dict[int, MsgRecord] = {}
        self._stop_producer = False
        self._stop_workers = False
        self.global_peak_depth = 0
        self._threads: list[threading.Thread] = []

    def _source_state(self, source: str) -> SourceQueueState:
        st = self._sources.get(source)
        if st is None:
            st = SourceQueueState(max_depth=self.source_limits.get(source, self.default_source_limit))
            self._sources[source] = st
            self._rr_order.append(source)
        return st

    def _total_depth_locked(self) -> int:
        return sum(len(s.items) for s in self._sources.values())

    def _finish_locked(self, rec: MsgRecord, state: str, text: str, reason: str = "") -> None:
        if rec.final_state != "pending":
            return
        rec.final_state = state
        rec.delivered_text = text
        rec.latency_ms = round((time.perf_counter() - rec.arrived_at) * 1000.0, 1)
        rec.reason = reason

    def start(self) -> None:
        self._threads = [threading.Thread(target=self._worker, daemon=True) for _ in range(self.workers)]
        for t in self._threads:
            t.start()

    def submit(self, msg_id: int, source: str, text: str, context: str = "", lang: str = "auto", arrived_at: float | None = None) -> None:
        ts = arrived_at if arrived_at is not None else time.perf_counter()
        rec = MsgRecord(msg_id=msg_id, source=source, text=text, context=context, lang=lang, arrived_at=ts)
        key = (source, text, context)
        with self._cond:
            self._records[msg_id] = rec
            # 1. Exact cache hit -> dispatch immediately with original msg_id accounting
            if key in self._cache:
                self._finish_locked(rec, "cache_hit_dispatched", self._cache[key])
                return
            # 2. Exact in-flight duplicate -> share inference result and dispatch to EVERY waiter
            waiters = self._in_flight.get(key)
            if waiters is not None:
                waiters.append(rec)
                return

            st = self._source_state(source)
            # 3. Per-source bounded queue: evict oldest ONLY from this overflowing source (keep original text)
            if len(st.items) >= st.max_depth:
                old_key, old_rec = st.items.popleft()
                st.dropped_overflow += 1
                self._finish_locked(old_rec, "dropped_source_overflow", old_rec.text, "source_queue_full")
                # Also drop any coalesced waiters attached to the evicted key (not yet dispatched to worker)
                for w in self._in_flight.pop(old_key, []):
                    if w.msg_id != old_rec.msg_id:
                        st.dropped_overflow += 1
                        self._finish_locked(w, "dropped_source_overflow", w.text, "coalesced_key_evicted")

            # 4. Global safety ceiling (evict oldest from the deepest source to preserve fairness)
            if self._total_depth_locked() >= self.global_max_depth:
                deepest = max(self._sources.values(), key=lambda x: len(x.items))
                if deepest.items:
                    old_key, old_rec = deepest.items.popleft()
                    deepest.dropped_overflow += 1
                    self._finish_locked(old_rec, "dropped_source_overflow", old_rec.text, "global_queue_full")
                    for w in self._in_flight.pop(old_key, []):
                        if w.msg_id != old_rec.msg_id:
                            deepest.dropped_overflow += 1
                            self._finish_locked(w, "dropped_source_overflow", w.text, "global_coalesced_evicted")

            self._in_flight[key] = [rec]
            st.items.append((key, rec))
            st.enqueued_total += 1
            if len(st.items) > st.peak_depth:
                st.peak_depth = len(st.items)
            tot = self._total_depth_locked()
            if tot > self.global_peak_depth:
                self.global_peak_depth = tot
            self._cond.notify()

    def _pop_next_locked(self) -> tuple[tuple[str, str, str], MsgRecord] | None:
        # Round-robin across sources so high-rate source cannot starve lower-rate source
        n = len(self._rr_order)
        for _ in range(n):
            src = self._rr_order[0]
            self._rr_order.rotate(-1)
            st = self._sources[src]
            if st.items:
                return st.items.popleft()
        return None

    def _worker(self) -> None:
        while True:
            with self._cond:
                while True:
                    picked = self._pop_next_locked()
                    if picked is not None:
                        break
                    if self._stop_workers or self._stop_producer:
                        return
                    self._cond.wait(timeout=0.05)
                key, lead = picked
                now = time.perf_counter()
                wait_ms = (now - lead.arrived_at) * 1000.0
                if wait_ms > self.queue_budget_ms:
                    waiters = self._in_flight.pop(key, [lead])
                    for w in waiters:
                        self._finish_locked(w, "expired_in_queue", w.text, f"wait_ms>{self.queue_budget_ms}")
                    continue

            t_start = time.perf_counter()
            try:
                zh, _, ok = self.infer_fn(lead.text, lead.context, self.infer_timeout_s)
            except Exception as exc:
                zh, ok = "", False
                err_name = type(exc).__name__
            else:
                err_name = ""
            infer_ms = (time.perf_counter() - t_start) * 1000.0

            with self._cond:
                waiters = self._in_flight.pop(key, [lead])
                if ok and zh:
                    self._cache[key] = zh
                    self._finish_locked(lead, "shown_ok", zh)
                    for w in waiters:
                        if w.msg_id != lead.msg_id:
                            self._finish_locked(w, "dedup_shared_dispatched", zh, f"shared_with:{lead.msg_id}")
                elif infer_ms >= self.infer_timeout_s * 950.0:
                    for w in waiters:
                        self._finish_locked(w, "timed_out_infer", w.text, f"infer_ms={round(infer_ms,1)}")
                else:
                    for w in waiters:
                        self._finish_locked(w, "mt_error_fallback", w.text, err_name or "mt_not_ok")

    def finish(self, drain_s: float = 5.0) -> dict[str, Any]:
        with self._cond:
            self._stop_producer = True
            self._cond.notify_all()
        deadline = time.perf_counter() + drain_s
        while time.perf_counter() < deadline:
            with self._cond:
                if self._total_depth_locked() == 0 and not self._in_flight:
                    break
            time.sleep(0.03)
        with self._cond:
            self._stop_workers = True
            self._cond.notify_all()
        for t in self._threads:
            t.join(timeout=5.0)

        with self._cond:
            # Any remaining queued or in-flight items are honestly marked omitted (keep original text).
            for st in self._sources.values():
                while st.items:
                    key, rec = st.items.popleft()
                    self._finish_locked(rec, "omitted", rec.text, "drain_timeout_queued")
                    for w in self._in_flight.pop(key, []):
                        if w.msg_id != rec.msg_id:
                            self._finish_locked(w, "omitted", w.text, "drain_timeout_coalesced")
            for key, waiters in list(self._in_flight.items()):
                for w in waiters:
                    self._finish_locked(w, "omitted", w.text, "drain_timeout_inflight")
            self._in_flight.clear()

            state_counts: dict[str, int] = collections.Counter()
            lat_all: list[float] = []
            lat_delivered: list[float] = []
            for rec in self._records.values():
                state_counts[rec.final_state] += 1
                if rec.latency_ms is not None:
                    lat_all.append(rec.latency_ms)
                    if rec.final_state in ("shown_ok", "cache_hit_dispatched", "dedup_shared_dispatched"):
                        lat_delivered.append(rec.latency_ms)

            per_source = {
                src: {
                    "limit": st.max_depth,
                    "enqueued_total": st.enqueued_total,
                    "peak_depth": st.peak_depth,
                    "dropped_overflow": st.dropped_overflow,
                }
                for src, st in self._sources.items()
            }

        def pctl(vals: list[float], p: float) -> float | None:
            if not vals:
                return None
            s = sorted(vals)
            return round(s[min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))], 1)

        all_states = (
            "shown_ok",
            "cache_hit_dispatched",
            "dedup_shared_dispatched",
            "expired_in_queue",
            "timed_out_infer",
            "dropped_source_overflow",
            "mt_error_fallback",
            "omitted",
        )
        reconcil = {k: int(state_counts.get(k, 0)) for k in all_states}
        accounted = sum(reconcil.values())
        input_total = len(self._records)
        return {
            "input_total": input_total,
            "reconciliation": {
                **reconcil,
                "accounted_sum": accounted,
                "balanced": accounted == input_total and state_counts.get("pending", 0) == 0,
                "unique_ids": len(self._records),
                "all_fallback_preserve_original": all(
                    rec.delivered_text == rec.text
                    for rec in self._records.values()
                    if rec.final_state in ("expired_in_queue", "timed_out_infer", "dropped_source_overflow", "mt_error_fallback", "omitted")
                ),
            },
            "queue_peaks": {
                "global_peak_depth": self.global_peak_depth,
                "global_max_depth": self.global_max_depth,
                "per_source": per_source,
            },
            "latency_ms_delivered": {
                "count": len(lat_delivered),
                "p50": pctl(lat_delivered, 0.50),
                "p95": pctl(lat_delivered, 0.95),
                "max": round(max(lat_delivered), 1) if lat_delivered else None,
            },
            "latency_ms_all_terminal": {
                "count": len(lat_all),
                "p50": pctl(lat_all, 0.50),
                "p95": pctl(lat_all, 0.95),
                "max": round(max(lat_all), 1) if lat_all else None,
            },
            "sample_records_tail": [
                {
                    "msg_id": r.msg_id,
                    "source": r.source,
                    "final_state": r.final_state,
                    "latency_ms": r.latency_ms,
                    "reason": r.reason,
                }
                for r in sorted(self._records.values(), key=lambda x: x.msg_id)[-20:]
            ],
        }
