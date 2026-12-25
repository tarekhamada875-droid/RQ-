// System-config edge cache (perf, owner-approved plan 2026-11-21).
//
// Firebase erasure PR 2 batch 10 (2026-12-08): the Firestore fallback in
// buildConfigBody was deleted. D1 is the only backend.
//
// OWNER-APPROVED DESIGN (chat 2026-11-21):
//   1. Cache the response for 30 days per cache key.
//   2. The cache key embeds a VERSION number stored in the Durable Object
//      "version board" (see workerPinRateLimiter.ts).
//   3. POST /api/admin/update-system-config bumps the version automatically.
//
// The manual "sync now" button + its endpoint were removed (chat
// 2026-12-16): every save already auto-bumps the version, so the manual
// hatch was redundant. The cached fields remain — the auto-bump-on-save is
// the single reliability mechanism.

import type { PinRateLimiterNamespace } from './workerPinRateLimiter';
import { SYSTEM_CONFIG_VERSION_BUCKET } from './workerPinRateLimiter';
import { getSystemConfigRow } from './db/repos/systemConfig';
import type { D1Db } from './db/repos/rows';
import { DEFAULT_ACCENT_COLOR } from '../shared/domain/theme';

const ACTIVE_SYSTEM_CONFIG_FIELDS = ['adminColor', 'paymentWalletNumber', 'supportPhone'] as const;

const DEFAULT_SYSTEM_CONFIG = {
  adminColor: DEFAULT_ACCENT_COLOR,
  paymentWalletNumber: '',
  supportPhone: ''
};

const SYSTEM_CONFIG_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const CACHE_KEY_PREFIX = 'https://rq-system-config-cache.internal/v';

function getNamespace(c: { env?: { PIN_RATE_LIMITER?: PinRateLimiterNamespace } }): PinRateLimiterNamespace | null {
  const ns = c.env?.PIN_RATE_LIMITER;
  if (!ns || typeof ns.idFromName !== 'function' || typeof ns.get !== 'function') return null;
  return ns;
}

function getCache(): Cache | null {
  const cachesRef = (globalThis as { caches?: { default?: Cache } }).caches;
  return cachesRef?.default ?? null;
}

async function callVersionBoard(ns: PinRateLimiterNamespace, action: 'config_version_get' | 'config_version_bump'): Promise<number | null> {
  try {
    const stub = ns.get(ns.idFromName(SYSTEM_CONFIG_VERSION_BUCKET));
    const res = await stub.fetch(`https://pin-rate-limiter/${SYSTEM_CONFIG_VERSION_BUCKET}`, {
      method: 'POST',
      body: JSON.stringify({ action })
    });
    if (!res.ok) return null;
    const data = await res.json() as { version?: unknown };
    return typeof data.version === 'number' && Number.isFinite(data.version) ? data.version : null;
  } catch {
    return null;
  }
}

export async function getSystemConfigCacheVersion(ns: PinRateLimiterNamespace): Promise<number | null> {
  return callVersionBoard(ns, 'config_version_get');
}

export async function bumpSystemConfigCacheVersion(ns: PinRateLimiterNamespace): Promise<number | null> {
  return callVersionBoard(ns, 'config_version_bump');
}

/**
 * D1-only fresh read (Firebase erasure: Firestore fallback deleted).
 */
async function buildConfigBody(env?: {
  DB?: unknown;
  [key: string]: unknown;
}): Promise<{ success: true; config: Record<string, unknown> }> {
  // Firebase erasure PR 2 batch 10 (2026-12-08): D1 is the only backend.
  if (env?.DB) {
    const row = await getSystemConfigRow(env.DB as D1Db, 'global');
    const activeConfig: Record<string, any> = {};
    if (row) {
      for (const field of ACTIVE_SYSTEM_CONFIG_FIELDS) {
        if (row[field] !== null && row[field] !== undefined) activeConfig[field] = row[field];
      }
    }
    return { success: true, config: { ...DEFAULT_SYSTEM_CONFIG, ...activeConfig } };
  }
  return { success: true, config: { ...DEFAULT_SYSTEM_CONFIG } };
}

function jsonHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers({ 'content-type': 'application/json' });
  headers.set('cache-control', 'no-store');
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return headers;
}

export async function loadSystemConfigFresh(c: { env?: Record<string, unknown>; json: (body: unknown) => Response }): Promise<Response> {
  const body = await buildConfigBody(c.env);
  return c.json(body);
}

export async function loadSystemConfigCached(
  c: {
    env?: { PIN_RATE_LIMITER?: PinRateLimiterNamespace } & Record<string, unknown>;
    json: (body: unknown) => Response;
  }
): Promise<Response> {
  const ns = getNamespace(c);
  const cache = getCache();
  if (!ns || !cache) {
    return loadSystemConfigFresh(c);
  }
  try {
    const version = await getSystemConfigCacheVersion(ns);
    if (version === null) {
      return loadSystemConfigFresh(c);
    }
    const key = `${CACHE_KEY_PREFIX}${version}`;
    const cached = await cache.match(key);
    if (cached) {
      const text = await cached.text();
      return new Response(text, { status: 200, headers: jsonHeaders({ 'x-rq-config-cache': 'hit' }) });
    }
    const body = await buildConfigBody(c.env);
    const entry = new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${SYSTEM_CONFIG_CACHE_TTL_SECONDS}` }
    });
    await cache.put(key, entry);
    return new Response(JSON.stringify(body), { status: 200, headers: jsonHeaders({ 'x-rq-config-cache': 'miss' }) });
  } catch (err) {
    console.warn('[systemConfigCache] cache path failed, serving fresh:', err);
    return loadSystemConfigFresh(c);
  }
}
