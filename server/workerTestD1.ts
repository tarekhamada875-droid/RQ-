/**
 * D1-backend test harness (Phase 3 PR 6).
 *
 * Composes with installDefaultWorkerTestSessionHeaders (since PR 7 the
 * session fixtures are seeded into BOTH stores — Firestore virtual docs and
 * D1 rows — so the auth middleware resolves sessions from the active
 * backend): this wrapper injects the backend flag and the TestD1 instance
 * into the request env ONLY while `state.db` is set — when it is null the
 * request runs the default Firestore path. That lets one test file drive
 * the same scenario against both backends and compare responses.
 */
import type { TestD1 } from './db/testD1';

export interface D1BackendTestState {
  db: TestD1 | null;
}

export function installD1BackendEnv(api: { fetch: (...args: any[]) => any }, state: D1BackendTestState) {
  const originalFetch = api.fetch.bind(api);
  api.fetch = async (input: any, ...rest: any[]) => {
    if (!(input instanceof Request)) return originalFetch(input, ...rest);
    const callerEnv = (rest[0] || {}) as Record<string, unknown>;
    if (!state.db) return originalFetch(input, ...rest);
    const env = { ...callerEnv, DATA_BACKEND: 'd1', DB: state.db };
    return originalFetch(input, env, ...rest.slice(1));
  };
}
