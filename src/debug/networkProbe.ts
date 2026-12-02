/**
 * networkProbe — PerformanceObserver-based Firestore channel monitor.
 *
 * WHY (owner bandwidth report, 2026-12-02): the owner sees a CONSTANT
 * 100→150 KB/s drain on every device with the garage dashboard open and
 * nothing else running. A full client audit (2026-12-02) found the app
 * itself is idle-silent on that screen: exactly one Firestore listener
 * (garages/{id}), an hourly heartbeat, a 6-hour clock sync, zero client
 * Firestore writes, zero beacons/XHR/EventSource, no polling. The only
 * component that CAN produce sustained traffic without user action is the
 * Firestore transport itself — and src/firebase.ts carried
 * `experimentalAutoDetectLongPolling: true`, added incidentally by the
 * Nov 3 #579 refactor (the pre-#579 config had no such flag). On proxied
 * mobile networks the SDK's one-shot auto-detect locks the session into
 * HTTP long-polling, and known SDK regressions (firebase-js-sdk #7686,
 * #8176) keep it there permanently — the visible signature is a stream of
 * short-lived `/google.firestore.v1.Firestore/Listen/channel` POST cycles.
 *
 * This probe measures that signature ON DEVICE, without DevTools, gated
 * behind ?debug=1 like the rest of the debug tooling:
 *   - Healthy WebChannel streaming: the /channel request stays open for
 *     minutes, so the resource timeline shows almost NO completed channel
 *     entries per minute (a completed entry appears only on reconnect,
 *     with duration ≈ the full stream lifetime).
 *   - Long-polling: every poll cycle completes (~every 30s at best).
 *   - Long-polling STORM (the suspected 100 KB/s source): many completed
 *     channel entries per minute with SHORT durations.
 *
 * Byte totals are best-effort: cross-origin responses without
 * Timing-Allow-Origin report transferSize 0, so the verdict is driven by
 * request COUNT and DURATION (each /channel cycle costs ~1.5-3 KB of
 * headers + protobuf overhead regardless).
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
  /** Completed request lifetime in ms (streaming reconnects show the whole stream length). */
  duration: number;
  /** Bytes over the wire when readable (0 for opaque cross-origin). */
  transferSize: number;
}

export interface ChannelBucket {
  /** Completed /channel requests inside the rolling window. */
  count60s: number;
  /** Average completed-request duration inside the window (ms). */
  avgDurationMs60s: number | null;
  /** Longest completed-request duration inside the window (ms). */
  maxDurationMs60s: number;
  /** Sum of transferSize inside the window (0 when opaque). */
  bytes60s: number;
  /** Completed channel requests since page load (not windowed). */
  totalSinceBoot: number;
}

export interface ProbeSnapshot {
  firestoreChannel: ChannelBucket;
  apiRequests60s: number;
  apiBytes60s: number;
  otherRequests60s: number;
  /** Human-readable one-line verdict in Arabic for the owner HUD. */
  verdict: string;
  /** true when the storm signature is detected in the current window. */
  stormSuspected: boolean;
}

const MAX_ENTRIES = 900;
/** Rolling analysis window. One minute smooths single reconnect blips. */
const WINDOW_MS = 60_000;
/** A healthy long-poll cycle is ~30s; anything below this completing often = storm. */
const STORM_MAX_AVG_MS = 10_000;
/** More than this many completed channel requests/min = storm territory. */
const STORM_MIN_COUNT = 6;
/** Normal long-polling completes at most ~2-3 cycles/min (30s hold). */
const NORMAL_LONGPOLL_MAX_COUNT = 3;

const FIRESTORE_CHANNEL_MARKERS = [
  'firestore.googleapis.com',
  '/google.firestore.v1.Firestore/Listen/channel',
  '/google.firestore.v1.Firestore/Write/channel',
];

function isFirestoreChannel(name: string): boolean {
  // firestore.googleapis.com + a /channel path (Listen or Write stream).
  return FIRESTORE_CHANNEL_MARKERS.some((m) => name.includes(m));
}

function isWorkerApi(name: string): boolean {
  return name.includes('workers.dev') || name.includes('pages.dev');
}

/**
 * Pure aggregator over raw resource entries — unit-tested directly so the
 * storm math does not depend on a live PerformanceObserver.
 */
export function summarizeProbeEntries(entries: ProbeEntry[], nowMs: number, windowMs = WINDOW_MS): ProbeSnapshot {
  const windowStart = nowMs - windowMs;
  let channelCount60s = 0;
  let channelDurationSum = 0;
  let channelMaxDuration = 0;
  let channelBytes = 0;
  let channelTotal = 0;
  let apiCount60s = 0;
  let apiBytes = 0;
  let otherCount60s = 0;

  for (const entry of entries) {
    if (isFirestoreChannel(entry.name)) {
      channelTotal += 1;
      if (entry.startTime >= windowStart && entry.startTime <= nowMs) {
        channelCount60s += 1;
        channelDurationSum += entry.duration;
        if (entry.duration > channelMaxDuration) channelMaxDuration = entry.duration;
        channelBytes += entry.transferSize;
      }
    } else if (isWorkerApi(entry.name)) {
      if (entry.startTime >= windowStart && entry.startTime <= nowMs) {
        apiCount60s += 1;
        apiBytes += entry.transferSize;
      }
    } else if (entry.startTime >= windowStart && entry.startTime <= nowMs) {
      otherCount60s += 1;
    }
  }

  const avg = channelCount60s > 0 ? channelDurationSum / channelCount60s : null;

  let verdict: string;
  let stormSuspected = false;
  if (channelCount60s === 0) {
    verdict = 'قناة Firestore سليمة — بث مباشر، لا توجد دورات مكتملة خلال آخر دقيقة';
  } else if (channelCount60s >= STORM_MIN_COUNT || (avg !== null && avg < STORM_MAX_AVG_MS && channelCount60s > NORMAL_LONGPOLL_MAX_COUNT)) {
    stormSuspected = true;
    verdict = `تحذير: ${channelCount60s} دورة قناة قصيرة خلال آخر دقيقة (متوسط ${Math.round(avg ?? 0) / 1000}s) — نمط long-polling المتكرر، هذا هو مصدر الاستهلاك`;
  } else if (channelCount60s <= NORMAL_LONGPOLL_MAX_COUNT && avg !== null && avg >= 25_000) {
    verdict = `long-polling بطيء طبيعي — ${channelCount60s} دورة (~30 ثانية لكل دورة)`;
  } else {
    verdict = `نشاط قناة متوسط — ${channelCount60s} دورة خلال آخر دقيقة`;
  }

  return {
    firestoreChannel: {
      count60s: channelCount60s,
      avgDurationMs60s: avg,
      maxDurationMs60s: channelMaxDuration,
      bytes60s: channelBytes,
      totalSinceBoot: channelTotal,
    },
    apiRequests60s: apiCount60s,
    apiBytes60s: apiBytes,
    otherRequests60s: otherCount60s,
    verdict,
    stormSuspected,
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
  // than the keep window can no longer influence any 60s verdict.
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
