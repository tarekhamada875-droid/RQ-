/**
 * Dev-only local API server (E2E browser smoke + local development).
 *
 * The production backend is the Cloudflare Worker (server/cloudflareWorker.ts),
 * built with tools/build-cloudflare.mjs and deployed from dist/worker.js. That
 * bundle uses the REST client (server/firebaseWorkerAdmin.ts), which talks to
 * googleapis.com only and can never reach the Firebase emulators. This harness
 * exists solely to run the same real Worker route graph under Node, where the
 * firebase-admin dev facade (server/firebaseAdmin.ts) honors
 * FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST.
 *
 * It lives in tools/, is started with `npm run dev:api`, and is never deployed.
 * It must not gain production duties, deployment paths, or a duplicate route
 * graph. Requires emulator env from the caller:
 * FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST, FIREBASE_PROJECT_ID,
 * FIREBASE_DATABASE_ID (see tools/ui-fixture-browser-smoke.mjs).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { api } from '../server/api';
import { createTestD1 } from '../server/db/testD1';
import { saveEntityPinD1 } from '../server/db/writePort/pinRepo';

const port = Number(process.env.PORT) || 8787;
const MAX_REQUEST_BODY_BYTES = 1_048_576; // same 1 MiB limit the production Worker enforces

// Firebase erasure PR 2 batch 9: verify-pin and the session lifecycle routes
// are D1-only, so the harness needs a local D1. Session/data routes that still
// branch on resolveDataBackend stay on the Firestore emulator (DATA_BACKEND is
// deliberately NOT set here); only the unconditional D1 routes read this DB.
const localD1 = createTestD1();

async function seedLocalD1(): Promise<void> {
  const now = Date.now();
  await localD1.prepare(
    "INSERT OR IGNORE INTO admin_settings (id, isActive, updatedAt) VALUES ('auth_pin', 1, ?)"
  ).bind(now).run();
  await localD1.prepare(
    "INSERT OR IGNORE INTO garages (id, name, phone, hourlyRate, credits, billingModel, totalRevenue, status, updatedAt) VALUES ('ui-fixture-garage', 'UI Fixture Garage', '01000000000', 25, 500, 'prepaid_credits', 875, 'active', ?)"
  ).bind(now).run();
  await localD1.prepare(
    "INSERT OR IGNORE INTO delegates (id, name, phone, status, updatedAt) VALUES ('ui-fixture-delegate', 'UI Fixture Delegate', '01000000001', 'active', ?)"
  ).bind(now).run();
  await saveEntityPinD1(localD1, 'admin_settings', 'auth_pin', '47159');
  await saveEntityPinD1(localD1, 'garages', 'ui-fixture-garage', '52841');
  await saveEntityPinD1(localD1, 'delegates', 'ui-fixture-delegate', '83614');
}

await seedLocalD1();

const localEnv: Record<string, unknown> = {
  ENVIRONMENT: 'local',
  DB: localD1,
  // Dev-only HMAC key for Worker-issued session tokens (Phase 1 PR 2). The
  // production value is a Cloudflare secret provisioned by the deploy job;
  // this stand-in only ever signs tokens for the local emulator harness.
  SESSION_TOKEN_SECRET: process.env.SESSION_TOKEN_SECRET || 'local-dev-only-session-token-secret-0123456789abcdef',
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
  FIREBASE_DATABASE_ID: process.env.FIREBASE_DATABASE_ID,
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS ?? '',
  // Local stand-in for the PIN_RATE_LIMITER Durable Object binding: always allow.
  PIN_RATE_LIMITER: {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async () => new Response(JSON.stringify({ success: true, allowed: true }), {
        headers: { 'content-type': 'application/json' },
      }),
    }),
  },
};

function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const method = (request.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return Promise.resolve(undefined);
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        request.destroy();
        reject(new Error('REQUEST_BODY_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    request.once('end', () => resolveBody(Buffer.concat(chunks, total)));
    request.once('error', reject);
  });
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url || '/', `http://${request.headers.host || `127.0.0.1:${port}`}`);
  const method = (request.method || 'GET').toUpperCase();
  const body = await readBody(request);
  const fetchRequest = new Request(url, {
    method,
    headers: request.headers as Record<string, string>,
    body,
  });
  const fetchResponse = await api.fetch(fetchRequest, localEnv as never);
  response.statusCode = fetchResponse.status;
  // Headers.forEach merges repeated Set-Cookie values into one comma-joined
  // string, which corrupts cookie attributes; forward them natively instead.
  const headersWithGetSetCookie = fetchResponse.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies = typeof headersWithGetSetCookie.getSetCookie === 'function' ? headersWithGetSetCookie.getSetCookie() : [];
  fetchResponse.headers.forEach((value, key) => { if (key.toLowerCase() !== 'set-cookie') response.setHeader(key, value); });
  if (setCookies.length > 0) response.setHeader('set-cookie', setCookies.length === 1 ? setCookies[0] : setCookies);
  response.end(fetchResponse.body ? Buffer.from(await fetchResponse.arrayBuffer()) : undefined);
}

const server = createServer((request, response) => {
  handle(request, response).catch((error) => {
    try {
      const tooLarge = error instanceof Error && error.message === 'REQUEST_BODY_TOO_LARGE';
      if (!response.headersSent) {
        response.statusCode = tooLarge ? 413 : 500;
        response.setHeader('content-type', 'application/json');
      }
      if (!response.writableEnded) {
        response.end(JSON.stringify({
          success: false,
          error: tooLarge ? 'REQUEST_BODY_TOO_LARGE' : 'LOCAL_API_SERVER_ERROR',
          message: error instanceof Error ? error.message : String(error),
        }));
      }
    } catch {
      // The client may already be gone; nothing useful to write.
    }
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[RQ local API server] listening on http://127.0.0.1:${port} (dev-only harness; production is the Cloudflare Worker)`);
});
