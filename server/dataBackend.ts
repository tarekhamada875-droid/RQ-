/**
 * DATA_BACKEND flag (Phase 3 of the Firebase-to-Cloudflare migration).
 *
 * Every ported route resolves its backend through resolveDataBackend:
 *   * 'firestore' (default) — the existing path, byte-for-byte unchanged.
 *   * 'd1'                  — the D1 read/write port.
 *
 * The flag is read from the Worker env per request, so tests can parametrize
 * it and cutover (migration PR 10) is a deploy-var flip, not a code change.
 */
export type DataBackend = 'firestore' | 'd1';

export interface DataBackendEnv {
  DATA_BACKEND?: string;
  DB?: unknown;
}

export function resolveDataBackend(env: DataBackendEnv | undefined): DataBackend {
  return env?.DATA_BACKEND === 'd1' ? 'd1' : 'firestore';
}
