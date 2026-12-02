import { describe, expect, it } from 'vitest';
import { api } from './api';

describe('canonical Hono API', () => {
  it('serves health through the Fetch contract', async () => {
    const response = await api.request('http://localhost/api/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ok', runtime: 'cloudflare-worker' });
  });

  it('preserves the version response envelope', async () => {
    const response = await api.request('http://localhost/api/version');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ version: '1.0.0', status: 'operational' });
  });

  it('preserves unauthenticated route protection', async () => {
    const response = await api.request('http://localhost/api/garages');
    expect(response.status).toBe(401);
    expect((await response.json()).error).toContain('Bearer token required');
  });
});
