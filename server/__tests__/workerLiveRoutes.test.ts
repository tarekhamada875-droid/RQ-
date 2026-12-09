/**
 * Tier 2 live-route contracts over the real app: ticket issuance is scoped
 * (garage → own garage, admin → named garage, delegate/viewer refused) and
 * the WS door rejects bad tickets before any DO lookup. The WebSocket
 * upgrade itself requires the Workers runtime and is covered by CI/E2E.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

import { api } from '../api';
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const SECRET = 'test-secret-for-live-routes-0123456789abcdef';
const workerEnv = { SESSION_TOKEN_SECRET: SECRET };

function postTicket(token: string, body: Record<string, unknown> = {}) {
  return api.fetch(new Request('http://localhost/api/live/ticket', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }), workerEnv);
}

function wsRequest(garageId: string, query: string, upgrade = 'websocket') {
  return api.fetch(new Request(`http://localhost/api/live/garages/${encodeURIComponent(garageId)}/ws${query}`, {
    headers: upgrade ? { upgrade } : {}
  }), workerEnv);
}

describe('POST /api/live/ticket', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = createTestD1();
  });

  it('mints a ticket bound to the garage role own garage', async () => {
    const response = await postTicket('valid-garage-token-g1');
    expect(response.status).toBe(200);
    const body = await response.json() as { success: boolean; ticket: string; wsPath: string; expiresAt: number };
    expect(body.success).toBe(true);
    expect(body.wsPath).toBe('/api/live/garages/g1/ws');
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    expect(body.ticket.split('.')).toHaveLength(2);
  });

  it('refuses a garage role asking for another garage', async () => {
    const response = await postTicket('valid-garage-token-g1', { garageId: 'g2' });
    expect(response.status).toBe(403);
  });

  it('lets admin name any garage but refuses without one', async () => {
    const named = await postTicket('valid-admin-token', { garageId: 'g7' });
    expect(named.status).toBe(200);
    const body = await named.json() as { wsPath: string };
    expect(body.wsPath).toBe('/api/live/garages/g7/ws');

    const unnamed = await postTicket('valid-admin-token');
    expect(unnamed.status).toBe(403);
  });

  it('refuses delegate, viewer, and anonymous callers', async () => {
    expect((await postTicket('valid-delegate-token')).status).toBe(403);
    expect((await postTicket('valid-viewer-token')).status).toBe(403);
    expect((await postTicket('not-a-real-token')).status).toBe(401);
  });
});

describe('GET /api/live/garages/:garageId/ws', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = createTestD1();
  });

  it('requires a WebSocket upgrade', async () => {
    const response = await wsRequest('g1', '?ticket=x', '');
    expect(response.status).toBe(426);
  });

  it('rejects an invalid ticket before touching any room', async () => {
    const response = await wsRequest('g1', '?ticket=tampered.value');
    expect(response.status).toBe(403);
    const body = await response.json() as { error: string };
    expect(body.error).toBe('INVALID_LIVE_TICKET');
  });

  it('accepts a valid ticket and reports LIVE_ROOM_UNAVAILABLE when no DO binding exists (local harness)', async () => {
    const ticketResponse = await postTicket('valid-garage-token-g1');
    const { ticket } = await ticketResponse.json() as { ticket: string };
    const response = await wsRequest('g1', `?ticket=${encodeURIComponent(ticket)}`);
    expect(response.status).toBe(503);
    const body = await response.json() as { error: string };
    expect(body.error).toBe('LIVE_ROOM_UNAVAILABLE');
  });
});
