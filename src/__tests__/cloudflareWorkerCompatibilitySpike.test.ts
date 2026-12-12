import { beforeEach, describe, it, expect } from 'vitest';
import { MockFirestore } from '../../server/workerTestFirestore';

const mockDb = new MockFirestore();

import { api } from '../../server/api';

beforeEach(() => mockDb.clear());

describe('CF2 — Cloudflare Worker Runtime Compatibility Spike', () => {
  it('1. Verifies health and version endpoints under worker runtime', async () => {
    const healthRes = await api.fetch(new Request('http://localhost/api/health'));
    expect(healthRes.status).toBe(200);
    const healthBody = await healthRes.json() as any;
    expect(healthBody.status).toBe('ok');
    expect(healthBody.runtime).toBe('cloudflare-worker');

    const versionRes = await api.fetch(new Request('http://localhost/api/version'));
    expect(versionRes.status).toBe(200);
    const versionBody = await versionRes.json() as any;
    expect(versionBody.version).toBe('1.0.0');
    expect(versionBody.status).toBe('operational');
  });

  it('7. Verifies concurrent synthetic requests handling', async () => {
    const requests = Array.from({ length: 15 }, (_, i) =>
      api.fetch(new Request(`http://localhost/api/health?req=${i}`))
    );
    const responses = await Promise.all(requests);
    for (const res of responses) {
      expect(res.status).toBe(200);
    }
  });
});
