import { vi, describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { MockFirestore, mockAdminAuth } from '../../server/workerTestFirestore';

const mockDb = new MockFirestore();

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { api } from '../../server/api';

describe('CF1 — Cloudflare Worker Deployment Contract', () => {
  it('verifies wrangler.toml declares the active production Worker only', () => {
    const wranglerPath = resolve(process.cwd(), 'wrangler.toml');
    expect(existsSync(wranglerPath)).toBe(true);

    const content = readFileSync(wranglerPath, 'utf8');
    expect(content).toContain('name = "rq"');
    expect(content).toContain('main = "server/cloudflareWorker.ts"');
    expect(content).toContain('compatibility_flags = ["nodejs_compat", "allow_eval_during_startup"]');
    expect(content).toContain('FIREBASE_PROJECT_ID');
    expect(content).toContain('FIREBASE_DATABASE_ID');
    expect(content).not.toContain('[env.preproduction]');
    expect(content).not.toContain('rq-backend-pre');
  });

  it('serves GET /api/health with operational JSON response from worker', async () => {
    const commitSha = '0123456789abcdef0123456789abcdef01234567';
    const res = await api.fetch(new Request('http://localhost/api/health', {
      method: 'GET'
    }), { WORKER_COMMIT_SHA: commitSha });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.status).toBe('ok');
    expect(body.runtime).toBe('cloudflare-worker');
    expect(body.timestamp).toBeDefined();
    expect(body.commitSha).toBe(commitSha);
  });

  it('serves GET /api/version with version and environment metadata', async () => {
    const res = await api.fetch(new Request('http://localhost/api/version', {
      method: 'GET'
    }));

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.version).toBe('1.0.0');
    expect(body.commitSha).toBe('unknown');
    expect(body.runtime).toBe('cloudflare-worker');
    expect(body.status).toBe('operational');
    expect(body.environment).toBeDefined();
  });

  it('preserves the production version label while reporting its deployed commit SHA', async () => {
    const commitSha = '89abcdef0123456789abcdef0123456789abcdef';
    const res = await api.fetch(new Request('http://localhost/api/version', {
      method: 'GET'
    }), { WORKER_VERSION: '1.0.0-production', WORKER_COMMIT_SHA: commitSha });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.version).toBe('1.0.0-production');
    expect(body.commitSha).toBe(commitSha);
  });

  it('applies scoped CORS headers for allowed origins', async () => {
    const res = await api.fetch(new Request('http://localhost/api/version', {
      method: 'OPTIONS',
      headers: {
        'Origin': 'https://rq-acg.pages.dev',
        'Access-Control-Request-Method': 'GET'
      }
    }));

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://rq-acg.pages.dev');
    expect(res.headers.get('access-control-allow-methods')).toContain('GET');
  });
});
