// Dragon Lab strict reqId-isolated multiplexed native OCR client (0.13.0-lab, Round-8 P0-1/P0-2).
// Guarantees:
// 1. Strict reqId matching: replies carrying reqId ONLY resolve the exact matching in-flight reqId.
//    Unknown, duplicate, or expired reqIds are dropped immediately — NEVER cross-delivered to another request!
// 2. Legacy no-reqId isolation: when explicitly operating in legacyNoReqId mode, concurrency is forced to 1
//    (strictly serial) and any timeout disconnects & rebuilds the channel so stale unlabelled replies can never
//    poison subsequent requests.
// 3. Shared request identity + remaining time budget (budgetMs) + replaceable regionKey latest-only queue:
//    queued expired items are evicted before dispatch; newer requests for the same regionKey supersede older
//    queued items; in-flight non-interruptible tasks never kill the shared host on timeout and track real
//    occupancy & exhaustion recovery time.
let ocrPort = null;
let ocrTimer = null;
let ocrSeq = 0;
let ocrPortEpoch = 0;

const OCR_MAX_CONCURRENCY = 2;
const OCR_MAX_QUEUE = 12;
const OCR_DEFAULT_BUDGET_MS = 10000;
const OCR_LATE_TTL_MS = 30000;

const ocrInFlight = new Map();        // reqId -> entry (client still awaiting reply)
const ocrBackendBusy = new Map();     // reqId -> { portEpoch, sentAt, timedOutAt, legacy } (real backend slot occupancy)
const ocrQueue = [];                  // queued entries waiting for a slot
const ocrExpiredRecent = new Map();   // reqId -> expiredAt (for telemetry on late replies)

const ocrStats = {
  submitted: 0,
  completed: 0,
  timedOut: 0,
  queueExpired: 0,
  superseded: 0,
  cancelled: 0,
  lateDropped: 0,
  unknownDropped: 0,
  duplicateDropped: 0,
  legacyRebuilds: 0,
  portDisconnects: 0,
  maxInFlightObserved: 0,
  maxBackendBusyObserved: 0,
  waitMsSum: 0,
  waitMsMax: 0,
  waitCount: 0,
  exhaustedSince: null,
  exhaustedEvents: 0,
  lastExhaustedRecoveryMs: 0,
  maxExhaustedRecoveryMs: 0,
};

function _nowMs() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

function _markExhaustedCheck() {
  const cap = _effectiveCap();
  if (ocrBackendBusy.size >= cap) {
    if (ocrStats.exhaustedSince === null) {
      ocrStats.exhaustedSince = _nowMs();
      ocrStats.exhaustedEvents++;
    }
  } else if (ocrStats.exhaustedSince !== null) {
    const rec = Math.max(0, Math.round(_nowMs() - ocrStats.exhaustedSince));
    if (rec > 0) ocrStats.lastExhaustedRecoveryMs = rec;
    if (rec > ocrStats.maxExhaustedRecoveryMs) ocrStats.maxExhaustedRecoveryMs = rec;
    ocrStats.exhaustedSince = null;
  }
}

function _effectiveCap() {
  for (const b of ocrBackendBusy.values()) {
    if (b.legacy) return 1;
  }
  if (ocrQueue.length && ocrQueue[0].legacy) return 1;
  return OCR_MAX_CONCURRENCY;
}

function _pruneExpiredRecent(now) {
  for (const [k, ts] of ocrExpiredRecent.entries()) {
    if (now - ts > OCR_LATE_TTL_MS) ocrExpiredRecent.delete(k);
  }
}

function _scheduleIdleClose(idleMs = 90000) {
  clearTimeout(ocrTimer);
  if (!ocrInFlight.size && !ocrBackendBusy.size && !ocrQueue.length && ocrPort) {
    ocrTimer = setTimeout(() => closeOCR('idle'), idleMs);
  }
}

function closeOCR(reason = 'closed') {
  clearTimeout(ocrTimer);
  const old = ocrPort;
  ocrPort = null;
  for (const item of ocrInFlight.values()) {
    clearTimeout(item.timer);
    item.resolve({ fallback: true, reason, reqId: item.reqId });
  }
  ocrInFlight.clear();
  ocrBackendBusy.clear();
  if (reason !== 'legacy_timeout_rebuild') {
    while (ocrQueue.length) {
      const q = ocrQueue.shift();
      clearTimeout(q.timer);
      q.resolve({ fallback: true, reason, reqId: q.reqId });
    }
  }
  _markExhaustedCheck();
  try { old?.disconnect(); } catch {}
}

function _rebuildLegacyChannel() {
  ocrStats.legacyRebuilds++;
  clearTimeout(ocrTimer);
  const old = ocrPort;
  ocrPort = null;
  ocrBackendBusy.clear();
  for (const item of ocrInFlight.values()) {
    clearTimeout(item.timer);
    item.resolve({ fallback: true, reason: 'legacy_channel_rebuilt', reqId: item.reqId });
  }
  ocrInFlight.clear();
  _markExhaustedCheck();
  try { old?.disconnect(); } catch {}
  if (ocrQueue.length) {
    warmOCR();
    _pumpOcrQueue();
  }
}

function warmOCR(idleMs = 90000) {
  if (ocrPort) return;
  const epoch = ++ocrPortEpoch;
  const port = ocrPort = chrome.runtime.connectNative('local.dragon.lab');
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port === ocrPort) {
      ocrStats.portDisconnects++;
      closeOCR('port_disconnected');
    }
  });
  port.onMessage.addListener(result => {
    if (port !== ocrPort) return;
    const now = _nowMs();
    _pruneExpiredRecent(now);

    // Ignore daemon handshake / warmup acks cleanly
    if (result && result.ready && result.role === 'readImage' && result.reqId == null && !result.results) {
      return;
    }

    const hasReqId = result && result.reqId !== undefined && result.reqId !== null;
    if (hasReqId) {
      const rid = result.reqId;
      // Release real backend occupancy if this reqId was occupying a slot
      if (ocrBackendBusy.has(rid)) {
        ocrBackendBusy.delete(rid);
        _markExhaustedCheck();
      }
      if (ocrInFlight.has(rid)) {
        const item = ocrInFlight.get(rid);
        ocrInFlight.delete(rid);
        clearTimeout(item.timer);
        ocrStats.completed++;
        item.resolve(result);
      } else if (ocrExpiredRecent.has(rid)) {
        // Late reply for an already-timed-out or cancelled request: drop strictly!
        ocrExpiredRecent.delete(rid);
        ocrStats.lateDropped++;
      } else {
        // Unknown or duplicate reqId: drop strictly, NEVER cross-deliver!
        ocrStats.duplicateDropped++;
        ocrStats.unknownDropped++;
      }
      _pumpOcrQueue();
      _scheduleIdleClose();
      return;
    }

    // Response has NO reqId: ONLY accepted in explicit isolated serial legacy mode!
    if (ocrInFlight.size === 1 && ocrBackendBusy.size === 1) {
      const [rid, item] = ocrInFlight.entries().next().value;
      if (item.legacy === true && ocrBackendBusy.get(rid)?.portEpoch === epoch) {
        ocrInFlight.delete(rid);
        ocrBackendBusy.delete(rid);
        clearTimeout(item.timer);
        ocrStats.completed++;
        _markExhaustedCheck();
        item.resolve(result);
        _pumpOcrQueue();
        _scheduleIdleClose();
        return;
      }
    }
    // Otherwise an unlabelled reply on a multiplexed channel is strictly dropped!
    ocrStats.unknownDropped++;
    _scheduleIdleClose();
  });
  try {
    port.postMessage({ readImage: '1', warm: true });
  } catch {
    closeOCR('warm_post_failed');
    return;
  }
  ocrTimer = setTimeout(() => closeOCR('idle'), idleMs);
}

function _evictExpiredQueued(now) {
  for (let i = ocrQueue.length - 1; i >= 0; i--) {
    const q = ocrQueue[i];
    if (now >= q.deadlineAt) {
      ocrQueue.splice(i, 1);
      clearTimeout(q.timer);
      ocrStats.queueExpired++;
      q.resolve({ fallback: true, timeout: true, expiredInQueue: true, reqId: q.reqId });
    }
  }
}

function _pumpOcrQueue() {
  const now = _nowMs();
  _evictExpiredQueued(now);
  while (ocrQueue.length) {
    const next = ocrQueue[0];
    const cap = next.legacy ? 1 : OCR_MAX_CONCURRENCY;
    // Do not mix legacy serial request with multiplexed in-flight requests
    if (next.legacy && ocrBackendBusy.size > 0) break;
    if (!next.legacy && ocrBackendBusy.size >= cap) break;
    if (!next.legacy && [...ocrBackendBusy.values()].some(b => b.legacy)) break;

    ocrQueue.shift();
    const remMs = Math.round(next.deadlineAt - now);
    if (remMs <= 0) {
      clearTimeout(next.timer);
      ocrStats.queueExpired++;
      next.resolve({ fallback: true, timeout: true, expiredInQueue: true, reqId: next.reqId });
      continue;
    }

    const waitMs = Math.max(0, Math.round(now - next.enqueuedAt));
    ocrStats.waitMsSum += waitMs;
    ocrStats.waitCount++;
    if (waitMs > ocrStats.waitMsMax) ocrStats.waitMsMax = waitMs;

    warmOCR();
    if (!ocrPort) {
      clearTimeout(next.timer);
      next.resolve({ fallback: true, reason: 'port_unavailable', reqId: next.reqId });
      continue;
    }
    clearTimeout(ocrTimer);

    const epoch = ocrPortEpoch;
    ocrInFlight.set(next.reqId, next);
    ocrBackendBusy.set(next.reqId, { portEpoch: epoch, sentAt: now, timedOutAt: null, legacy: next.legacy });
    if (ocrInFlight.size > ocrStats.maxInFlightObserved) ocrStats.maxInFlightObserved = ocrInFlight.size;
    if (ocrBackendBusy.size > ocrStats.maxBackendBusyObserved) ocrStats.maxBackendBusyObserved = ocrBackendBusy.size;
    _markExhaustedCheck();

    const payload = next.legacy
      ? { tiles: next.tiles, budgetMs: remMs, regionKey: next.regionKey || undefined }
      : { reqId: next.reqId, tiles: next.tiles, budgetMs: remMs, regionKey: next.regionKey || undefined };
    try {
      ocrPort.postMessage(payload);
    } catch {
      ocrInFlight.delete(next.reqId);
      ocrBackendBusy.delete(next.reqId);
      clearTimeout(next.timer);
      _markExhaustedCheck();
      next.resolve({ fallback: true, reason: 'post_failed', reqId: next.reqId });
    }
  }
}

function cancelOcr(regionKey) {
  if (!regionKey) return 0;
  let removed = 0;
  for (let i = ocrQueue.length - 1; i >= 0; i--) {
    if (ocrQueue[i].regionKey === regionKey) {
      const [q] = ocrQueue.splice(i, 1);
      clearTimeout(q.timer);
      ocrStats.cancelled++;
      q.resolve({ fallback: true, cancelled: true, reqId: q.reqId });
      removed++;
    }
  }
  // Mark any in-flight request for this regionKey as cancelled on client side (do NOT kill shared port!)
  const now = _nowMs();
  for (const [rid, item] of [...ocrInFlight.entries()]) {
    if (item.regionKey === regionKey) {
      ocrInFlight.delete(rid);
      clearTimeout(item.timer);
      ocrExpiredRecent.set(rid, now);
      ocrStats.cancelled++;
      item.resolve({ fallback: true, cancelled: true, reqId: rid });
      removed++;
    }
  }
  return removed;
}

function readTiles(tiles, opts = {}) {
  if (!Array.isArray(tiles) || !tiles.length || tiles.length > 32) {
    return Promise.resolve({ fallback: true, reason: 'invalid_tiles' });
  }
  const now = _nowMs();
  _evictExpiredQueued(now);

  const rawBudget = Number(opts?.budgetMs);
  const budgetMs = Number.isFinite(rawBudget) && rawBudget > 0
    ? Math.max(50, Math.min(30000, Math.round(rawBudget)))
    : OCR_DEFAULT_BUDGET_MS;
  const regionKey = typeof opts?.regionKey === 'string' && opts.regionKey ? opts.regionKey : '';
  const legacy = opts?.legacyNoReqId === true;

  // Replaceable region: supersede any older queued request for the same regionKey!
  if (regionKey) {
    for (let i = ocrQueue.length - 1; i >= 0; i--) {
      if (ocrQueue[i].regionKey === regionKey) {
        const [old] = ocrQueue.splice(i, 1);
        clearTimeout(old.timer);
        ocrStats.superseded++;
        old.resolve({ fallback: true, superseded: true, reqId: old.reqId });
      }
    }
  }

  // Bound queue length cleanly (evict oldest queued non-current entry)
  if (ocrQueue.length >= OCR_MAX_QUEUE) {
    const oldest = ocrQueue.shift();
    clearTimeout(oldest.timer);
    ocrStats.queueExpired++;
    oldest.resolve({ fallback: true, dropped: true, reason: 'ocr_queue_full', reqId: oldest.reqId });
  }

  ocrStats.submitted++;
  const reqId = ++ocrSeq;
  const deadlineAt = now + budgetMs;

  return new Promise(resolve => {
    const entry = {
      reqId,
      tiles,
      regionKey,
      legacy,
      budgetMs,
      enqueuedAt: now,
      deadlineAt,
      resolve,
      timer: null,
    };

    entry.timer = setTimeout(() => {
      const tNow = _nowMs();
      // Case 1: still waiting in queue -> remove immediately
      const qi = ocrQueue.indexOf(entry);
      if (qi >= 0) {
        ocrQueue.splice(qi, 1);
        ocrStats.queueExpired++;
        ocrStats.timedOut++;
        resolve({ fallback: true, timeout: true, expiredInQueue: true, reqId });
        _scheduleIdleClose();
        return;
      }
      // Case 2: already in flight at backend
      if (ocrInFlight.has(reqId)) {
        ocrInFlight.delete(reqId);
        ocrStats.timedOut++;
        ocrExpiredRecent.set(reqId, tNow);
        const busy = ocrBackendBusy.get(reqId);
        if (busy) busy.timedOutAt = tNow;
        resolve({ fallback: true, timeout: true, reqId });
        if (legacy) {
          // Legacy unlabelled protocol MUST disconnect & rebuild channel after timeout!
          _rebuildLegacyChannel();
        } else {
          // Multiplexed protocol NEVER kills shared service for a single frame timeout!
          // Guard against permanent backend hang with a generous safety cleanup window (30s)
          setTimeout(() => {
            if (ocrBackendBusy.has(reqId)) {
              ocrBackendBusy.delete(reqId);
              _markExhaustedCheck();
              _pumpOcrQueue();
              _scheduleIdleClose();
            }
          }, OCR_LATE_TTL_MS);
        }
      }
    }, budgetMs);

    ocrQueue.push(entry);
    _pumpOcrQueue();
  });
}

function getOcrStats() {
  return {
    ...ocrStats,
    inFlightClient: ocrInFlight.size,
    backendBusy: ocrBackendBusy.size,
    queued: ocrQueue.length,
    waitMsAvg: ocrStats.waitCount ? Math.round(ocrStats.waitMsSum / ocrStats.waitCount) : 0,
    portOpen: !!ocrPort,
  };
}
