/**
 * Network probe aggregator tests — bandwidth audit 2026-12-02.
 *
 * The probe's job is to distinguish three Firestore channel regimes from
 * the resource timeline:
 *   1. Streaming (healthy): completed /channel entries are rare — the
 *      stream holds for minutes and a completion appears only on
 *      reconnect, with duration ≈ the whole stream lifetime.
 *   2. Normal long-polling: ~one completed cycle per ~30s hold.
 *   3. Long-polling storm (the suspected 100-150 KB/s source): many
 *      completed cycles per minute with short durations.
 *
 * These tests feed synthetic entries straight into summarizeProbeEntries —
 * the same pure function the live PerformanceObserver path uses.
 */
import { describe, expect, it } from 'vitest';
import { summarizeProbeEntries, toProbeEntry, type ProbeEntry } from './networkProbe';

const NOW = 10 * 60 * 1000; // 10 minutes after page load

function channelEntry(opts: { agoMs?: number; durationMs?: number; bytes?: number }): ProbeEntry {
  return {
    name: 'https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?gsessionid=x',
    startTime: NOW - (opts.agoMs ?? 0),
    duration: opts.durationMs ?? 30_000,
    transferSize: opts.bytes ?? 0,
  };
}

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
  it('streaming regime: zero completed channel entries inside the window reads as healthy', () => {
    // A stream that has been open for 4 minutes produces no completions —
    // an old reconnect from 5 minutes ago must not leak into the window.
    const snapshot = summarizeProbeEntries([channelEntry({ agoMs: 5 * 60_000, durationMs: 300_000 })], NOW);
    expect(snapshot.firestoreChannel.count60s).toBe(0);
    expect(snapshot.firestoreChannel.totalSinceBoot).toBe(1);
    expect(snapshot.stormSuspected).toBe(false);
    expect(snapshot.verdict).toContain('سليمة');
  });

  it('normal long-polling: ~2 slow (~30s) cycles per minute reads as slow-but-normal', () => {
    const snapshot = summarizeProbeEntries(
      [
        channelEntry({ agoMs: 50_000, durationMs: 29_000 }),
        channelEntry({ agoMs: 20_000, durationMs: 30_000 }),
      ],
      NOW,
    );
    expect(snapshot.firestoreChannel.count60s).toBe(2);
    expect(snapshot.stormSuspected).toBe(false);
    expect(snapshot.verdict).toContain('long-polling');
  });

  it('storm regime: many short channel cycles flagged as the bandwidth source', () => {
    const entries = Array.from({ length: 8 }, (_, i) =>
      channelEntry({ agoMs: (7 - i) * 7_000, durationMs: 6_000 }),
    );
    const snapshot = summarizeProbeEntries(entries, NOW);
    expect(snapshot.firestoreChannel.count60s).toBe(8);
    expect(snapshot.stormSuspected).toBe(true);
    expect(snapshot.verdict).toContain('تحذير');
  });

  it('elevated count with short holds is flagged even below 6/min', () => {
    // 4 completed cycles/min averaging ~9s means the channel re-opened
    // every ~15s instead of holding ~30s — 2x the normal request rate with
    // the "server never holds the poll" signature. A single streaming
    // reconnect cannot look like this (its completion duration is the whole
    // stream lifetime, minutes long, which lands in the healthy branch), so
    // flagging this pattern is correct, not a false positive.
    const entries = Array.from({ length: 4 }, (_, i) =>
      channelEntry({ agoMs: (3 - i) * 14_000, durationMs: 9_000 }),
    );
    const snapshot = summarizeProbeEntries(entries, NOW);
    expect(snapshot.stormSuspected).toBe(true);
  });

  it('moderate: a few mid-length cycles stays below the storm threshold', () => {
    const entries = Array.from({ length: 3 }, (_, i) =>
      channelEntry({ agoMs: (2 - i) * 18_000, durationMs: 15_000 }),
    );
    const snapshot = summarizeProbeEntries(entries, NOW);
    expect(snapshot.stormSuspected).toBe(false);
    expect(snapshot.verdict).toContain('متوسط');
  });

  it('a single short completion (one blip) does not cry storm', () => {
    const snapshot = summarizeProbeEntries(
      [channelEntry({ agoMs: 5_000, durationMs: 3_000 })],
      NOW,
    );
    expect(snapshot.stormSuspected).toBe(false);
    expect(snapshot.firestoreChannel.count60s).toBe(1);
  });

  it('buckets Worker API and other traffic separately from the Firestore channel', () => {
    const snapshot = summarizeProbeEntries(
      [
        workerApiEntry({ agoMs: 10_000, bytes: 2048 }),
        workerApiEntry({ agoMs: 30_000, bytes: 1024 }),
        otherEntry({ agoMs: 15_000 }),
        channelEntry({ agoMs: 5_000, durationMs: 28_000 }),
      ],
      NOW,
    );
    expect(snapshot.apiRequests60s).toBe(2);
    expect(snapshot.apiBytes60s).toBe(3072);
    expect(snapshot.otherRequests60s).toBe(1);
    expect(snapshot.firestoreChannel.count60s).toBe(1);
  });

  it('Write channel requests count toward the same Firestore bucket', () => {
    const snapshot = summarizeProbeEntries(
      [
        {
          name: 'https://firestore.googleapis.com/google.firestore.v1.Firestore/Write/channel',
          startTime: NOW - 1_000,
          duration: 27_000,
          transferSize: 0,
        },
      ],
      NOW,
    );
    expect(snapshot.firestoreChannel.count60s).toBe(1);
    expect(snapshot.firestoreChannel.totalSinceBoot).toBe(1);
  });

  it('entries older than the window are excluded from windowed counters', () => {
    const snapshot = summarizeProbeEntries(
      [
        workerApiEntry({ agoMs: 90_000 }),
        workerApiEntry({ agoMs: 10_000 }),
        channelEntry({ agoMs: 120_000, durationMs: 1_000 }),
      ],
      NOW,
    );
    expect(snapshot.apiRequests60s).toBe(1);
    expect(snapshot.firestoreChannel.count60s).toBe(0);
    expect(snapshot.firestoreChannel.totalSinceBoot).toBe(1);
  });

  it('empty timeline produces the healthy zero-state', () => {
    const snapshot = summarizeProbeEntries([], NOW);
    expect(snapshot.firestoreChannel.count60s).toBe(0);
    expect(snapshot.apiRequests60s).toBe(0);
    expect(snapshot.stormSuspected).toBe(false);
    expect(snapshot.firestoreChannel.avgDurationMs60s).toBeNull();
  });
});

describe('toProbeEntry', () => {
  it('copies only the four fields the aggregator needs', () => {
    const fake = {
      name: 'https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel',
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
