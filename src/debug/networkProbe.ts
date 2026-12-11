/**
 * networkProbe — PerformanceObserver-based network monitor.
 *
 * Originally built to detect Firestore channel long-polling storms
 * (owner bandwidth report, 2026-12-02). After the Firebase-to-D1
 * migration the browser does zero Firestore I/O, so the Firestore
 * channel bucket was removed. What remains is a lightweight Worker
 * API + other-traffic monitor for the debug HUD.
 *
 * COST when enabled: one observer callback per completed resource —
 * O(1) bookkeeping per entry, ring-capped at MAX_ENTRIES. Cost when
 * disabled (production, no ?debug=1): zero — nothing is constructed.
 */

export interface ProbeEntry {
  /** Full resource URL. */
  name: string;
  /** performance.now() timestamp of the request start. */
  startTime: number;
  /** Completed request lifetime in ms. */
  duration: number;
  /** Bytes over the wire when readable (0 for opaque cross-origin). */
  transferSize: number;
}

export interface ProbeSnapshot {
  apiRequests60s: number;
  apiBytes60s: number;
  otherRequests60s: number;
}

const MAX_ENTRIES = 900;
/** Rolling analysis window. One minute smooths single reconnect blips. */
const WINDOW_MS = 60_000;

function isWorkerApi(name: string): boolean {
  return name.includes('workers.dev') || name.includes('pages.dev');
}

/**
 * Pure aggregator over raw resource entries — unit-tested directly.
 */
export function summarizeProbeEntries(entries: ProbeEntry[], nowMs: number, windowMs = WINDOW_MS): ProbeSnapshot {
  const windowStart = nowMs - windowMs;
  let apiCount60s = 0;
  let apiBytes = 0;
  let otherCount60s = 0;

  for (const entry of entries) {
    if (isWorkerApi(entry.name)) {
      if (entry.startTime >= windowStart && entry.startTime <= nowMs) {
        apiCount60s += 1;
        apiBytes += entry.transferSize;
      }
    } else if (entry.startTime >= windowStart && entry.startTime <= nowMs) {
      otherCount60s += 1;
    }
  }

  return {
    apiRequests60s: apiCount60s,
    apiBytes60s: apiBytes,
    otherRequests60s: otherCount60s,
  };
}

/**
 * Extract the probe-relevant fields from a PerformanceResourceTiming.
 * Done here (not inline in the observer callback) so tests can feed
 * synthetic entries through the same path the observer uses.
 */
export function toProbeEntry(resource: PerformanceResourceTiming): ProbeEntry {
  return {
    name: resource.name,
    startTime: resource.startTime,
    duration: resource.duration,
    transferSize: resource.transferSize,
  };
}

const MAX_OBSERVED_KEEP_MS = 10 * 60 * 1000;

// Module-scope state — one probe per page instance. Idempotent start so
// DebugHud effect re-runs (StrictMode double-invoke in dev) never stack
// observers: a second startNetworkProbe() is a no-op.
let started = false;
let entries: ProbeEntry[] = [];
let observer: PerformanceObserver | null = null;

function prune(nowMs: number): void {
  // Keep the buffer bounded twice over: by count and by age. Entries older
  // than the keep window can no longer influence any 60s snapshot.
  const cutoff = nowMs - MAX_OBSERVED_KEEP_MS;
  if (entries.length > MAX_ENTRIES) {
    entries = entries.slice(entries.length - MAX_ENTRIES);
  }
  const firstAlive = entries.findIndex((e) => e.startTime >= cutoff);
  if (firstAlive > 0) {
    entries = entries.slice(firstAlive);
  }
}

export function startNetworkProbe(): void {
  if (started) return;
  if (typeof PerformanceObserver === 'undefined') return;
  try {
    // buffered: true replays every completed resource since page load, so
    // starting the probe from DebugHud (?debug=1) still sees the full
    // session timeline — including traffic from before the HUD opened.
    observer = new PerformanceObserver((list) => {
      const now = performance.now();
      for (const item of list.getEntries()) {
        entries.push(toProbeEntry(item as PerformanceResourceTiming));
      }
      prune(now);
    });
    observer.observe({ type: 'resource', buffered: true });
    started = true;
  } catch {
    // Old browsers without buffered resource observation: the probe stays
    // off and the HUD renders the zero-state. Never surface from debug tooling.
    observer = null;
  }
}

export function stopNetworkProbe(): void {
  try {
    observer?.disconnect();
  } catch {
    // Ignore disconnect races.
  }
  observer = null;
  started = false;
}

export function getNetworkProbeSnapshot(): ProbeSnapshot {
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  prune(now);
  return summarizeProbeEntries(entries, now);
}

// Test-only reset so unit tests can run in isolation.
export function __resetNetworkProbeForTests(): void {
  stopNetworkProbe();
  entries = [];
}
