// System-config edge cache tests (perf plan 2026-11-21).
// Covers: fallback (no board / no caches), miss → hit transition, auto-sync
// on save (version bump invalidates every colo), and read-count savings.
//
// The manual "sync now" endpoint + its test were removed (chat 2026-12-16):
// every save already auto-bumps the version, and the only cached field is
// `adminColor`. The dead `paymentWalletNumber` field (credit model retired)
// was removed in the same change, so tests now exercise `adminColor`.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { upsertSystemConfigFields } from '../../server/db/repos/systemConfig';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

import { api } from '../../server/api';
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api as any, d1State);
import { PinRateLimiterDurableObject, type PinRateLimiterNamespace } from '../../server/workerPinRateLimiter';
import { getSystemConfigCacheVersion } from '../../server/systemConfigCache';

class MemoryStorage {
  private readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }
}

class MemoryNamespace implements PinRateLimiterNamespace {
  private readonly records = new Map<string, MemoryStorage>();
  idFromName(name: string): string {
    return name;
  }
  get(id: string): { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } {
    let storage = this.records.get(id);
    if (!storage) {
      storage = new MemoryStorage();
      this.records.set(id, storage);
    }
    const object = new PinRateLimiterDurableObject({ storage });
    return { fetch: (input, init) => object.fetch(new Request(input, init)) };
  }
}

// Minimal stand-in for the Workers `caches.default` global so the vitest
// node environment can exercise the hit path.
class FakeEdgeCache {
  private readonly map = new Map<string, Response>();
  async match(key: RequestInfo | URL): Promise<Response | undefined> {
    const hit = this.map.get(String(key));
    return hit ? hit.clone() : undefined;
  }
  async put(key: RequestInfo | URL, response: Response): Promise<void> {
    this.map.set(String(key), response.clone());
  }
}

const makeEnv = () => ({ PIN_RATE_LIMITER: new MemoryNamespace() } as any);
const GARAGE_AUTH = { Authorization: 'Bearer valid-garage-token-g1' };
const ADMIN_AUTH = { Authorization: 'Bearer valid-admin-token' };

const getConfig = async (env?: any) =>
  api.fetch(new Request('http://localhost/api/system-config', { headers: GARAGE_AUTH }), env);

describe('System-config edge cache (owner plan: 30-day TTL + version board)', () => {
  beforeEach(() => {
    mockDb.clear();
    // Batch 11: the auth middleware resolves sessions from D1, so arm D1 and
    // seed the system_config row there for every scenario.
    d1State.db = createTestD1();
  });
  afterEach(() => {
    delete (globalThis as { caches?: unknown }).caches;
  });

  it('falls back to a fresh D1 read when no version board is configured', async () => {
    await upsertSystemConfigFields(d1State.db!, { adminColor: '#FF0000' });
    const res = await getConfig(); // no env → no PIN_RATE_LIMITER
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.config.adminColor).toBe('#FF0000');
    expect(res.headers.get('x-rq-config-cache')).toBeNull();
  });

  it('serves the second caller from the cache without another config read', async () => {
    (globalThis as { caches?: unknown }).caches = { default: new FakeEdgeCache() };
    const env = makeEnv();
    await upsertSystemConfigFields(d1State.db!, { adminColor: '#FF0000' });

    // First-ever GET = MISS: the config read populates the edge cache.
    await getConfig(env);
    const missRes = await getConfig(env);
    expect(missRes.headers.get('x-rq-config-cache')).toBe('hit');
    const missBody = await missRes.json() as any;
    expect(missBody.config.adminColor).toBe('#FF0000');

    // A later GET = HIT: served from the edge cache, identical body.
    const hitBody = await (await getConfig(env)).json() as any;
    expect(hitBody).toEqual(missBody);
  });

  it('auto-syncs on save: update-system-config bumps the board and the next reads serve the NEW values', async () => {
    (globalThis as { caches?: unknown }).caches = { default: new FakeEdgeCache() };
    const env = makeEnv();
    // Firebase erasure PR 2 (2026-12-08): update-system-config is D1-only,
    // so the whole scenario runs against D1.
    const db = createTestD1();
    await upsertSystemConfigFields(db, { adminColor: '#FF0000' });
    d1State.db = db;
    const ns = env.PIN_RATE_LIMITER;

    await getConfig(env); // warm v0 (color #FF0000)
    const staleHit = await getConfig(env);
    expect(staleHit.headers.get('x-rq-config-cache')).toBe('hit');
    expect((await staleHit.json() as any).config.adminColor).toBe('#FF0000');

    const save = await api.fetch(new Request('http://localhost/api/admin/update-system-config', {
      method: 'POST',
      headers: { ...ADMIN_AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ adminColor: '#00FF00' }),
    }), env);
    expect(save.status).toBe(200);
    const saveBody = await save.json() as any;
    expect(saveBody.success).toBe(true);

    // The board moved: the old v0 copy is now unreachable everywhere.
    expect(await getSystemConfigCacheVersion(ns)).toBe(1);

    // Same colo: the save bumped the version but did not eagerly warm the
    // new key, so the next read is a MISS (new v1 key) → one fresh read →
    // serves the NEW value and warms v1.
    const sameColo = await getConfig(env);
    expect(sameColo.headers.get('x-rq-config-cache')).toBe('miss');
    expect((await sameColo.json() as any).config.adminColor).toBe('#00FF00');
    // Second read on the same colo is now a HIT on the warmed v1.
    expect((await getConfig(env)).headers.get('x-rq-config-cache')).toBe('hit');

    // A colo that did NOT perform the save (fresh empty edge cache) sees the
    // new version key → MISS → one fresh config read → NEW value.
    (globalThis as { caches?: unknown }).caches = { default: new FakeEdgeCache() };
    const otherColo = await getConfig(env);
    expect(otherColo.headers.get('x-rq-config-cache')).toBe('miss');
    expect((await otherColo.json() as any).config.adminColor).toBe('#00FF00');
    const otherColoWarm = await getConfig(env);
    expect(otherColoWarm.headers.get('x-rq-config-cache')).toBe('hit');
  });

  it('falls back to a fresh read when the board is configured but the cache global is missing', async () => {
    // Board present, no `caches` global (e.g. unexpected runtime): must still
    // serve correctly — never break the endpoint because caching is absent.
    await upsertSystemConfigFields(d1State.db!, { adminColor: '#0000FF' });
    const res = await getConfig(makeEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-rq-config-cache')).toBeNull();
    expect((await res.json() as any).config.adminColor).toBe('#0000FF');
  });
});
