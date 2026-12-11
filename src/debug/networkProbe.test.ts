/**
 * Network probe aggregator tests.
 *
 * Tests the Worker API and other-traffic bucketing. The Firestore channel
 * bucket was removed after the Firebase-to-D1 migration (the browser does
 * zero Firestore I/O).
 */
import { describe, expect, it } from 'vitest';
import { summarizeProbeEntries, toProbeEntry, type ProbeEntry } from './networkProbe';

const NOW = 10 * 60 * 1000; // 10 minutes after page load

function workerApiEntry(opts: { agoMs?: number; bytes?: number }): ProbeEntry {
  return {
    name: 'https://rq.tarekhamada875.workers.dev/api/system-config',
    startTime: NOW - (opts.agoMs ?? 0),
    duration: 120,
    transferSize: opts.bytes ?? 0,
  };
}

function otherEntry(opts: { agoMs?: number }): ProbeEntry {
  return {
    name: 'https://www.google-analytics.com/collect',
    startTime: NOW - (opts.agoMs ?? 0),
    duration: 80,
    transferSize: 0,
  };
}

describe('summarizeProbeEntries', () => {
  it('buckets Worker API and other traffic separately', () => {
    const snapshot = summarizeProbeEntries(
      [
        workerApiEntry({ agoMs: 10_000, bytes: 2048 }),
        workerApiEntry({ agoMs: 30_000, bytes: 1024 }),
        otherEntry({ agoMs: 15_000 }),
      ],
      NOW,
    );
    expect(snapshot.apiRequests60s).toBe(2);
    expect(snapshot.apiBytes60s).toBe(3072);
    expect(snapshot.otherRequests60s).toBe(1);
  });

  it('entries older than the window are excluded from windowed counters', () => {
    const snapshot = summarizeProbeEntries(
      [
        workerApiEntry({ agoMs: 90_000 }),
        workerApiEntry({ agoMs: 10_000 }),
      ],
      NOW,
    );
    expect(snapshot.apiRequests60s).toBe(1);
  });

  it('empty timeline produces the zero-state', () => {
    const snapshot = summarizeProbeEntries([], NOW);
    expect(snapshot.apiRequests60s).toBe(0);
    expect(snapshot.otherRequests60s).toBe(0);
  });
});

describe('toProbeEntry', () => {
  it('copies only the four fields the aggregator needs', () => {
    const fake = {
      name: 'https://rq.tarekhamada875.workers.dev/api/health',
      startTime: 123,
      duration: 456,
      transferSize: 789,
      initiatorType: 'fetch',
      nextHopProtocol: 'h2',
    } as unknown as PerformanceResourceTiming;
    const entry = toProbeEntry(fake);
    expect(entry).toEqual({ name: fake.name, startTime: 123, duration: 456, transferSize: 789 });
    expect(Object.keys(entry)).toHaveLength(4);
  });
});
