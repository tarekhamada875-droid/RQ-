/**
 * Tier 2 live-room routes (owner-approved design, 2026-12):
 *   POST /api/live/ticket           — exchange the session for a 60s live ticket
 *   GET  /api/live/garages/:id/ws   — ticket-verified WebSocket upgrade into
 *                                     the garage's GarageLiveRoomDurableObject
 *
 * Ticket scope: only roles that watch a garage dashboard — 'garage' (own
 * garage only) and 'admin' (any garage it names). Delegates keep their
 * 180s polling dashboard and are refused here for now.
 */

import type { WorkerApp } from './cloudflareWorker';
import { requireWorkerAuth } from './sessionInfrastructure';
import { getSessionTokenSecret } from './sessionTokens';
import { LIVE_TICKET_TTL_MS, mintLiveTicket, verifyLiveTicket } from './workerLiveRoom';

export function registerLiveRoutes(app: WorkerApp): void {
  app.post('/api/live/ticket', requireWorkerAuth, async (c) => {
    const user = c.get('user');
    const role = user?.role;
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const requestedGarageId = typeof (body as Record<string, unknown>).garageId === 'string'
      ? (body as { garageId: string }).garageId
      : '';

    let garageId: string | null = null;
    if (role === 'garage') {
      garageId = user?.garageId || null;
    } else if (role === 'admin') {
      garageId = requestedGarageId || null;
    }
    if (role === 'garage' && requestedGarageId && requestedGarageId !== garageId) {
      return c.json({ success: false, error: 'GARAGE_SCOPE_MISMATCH' }, 403);
    }
    if (!garageId) {
      return c.json({ success: false, error: 'FORBIDDEN: role cannot watch a garage live room' }, 403);
    }

    const secret = getSessionTokenSecret(c.env);
    if (!secret) return c.json({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' }, 503);
    const ticket = await mintLiveTicket({ uid: user?.uid || '', role: role || '', garageId }, secret);
    if (!ticket) return c.json({ success: false, error: 'LIVE_TICKET_MINT_FAILED' }, 500);
    return c.json({
      success: true,
      ticket,
      wsPath: `/api/live/garages/${encodeURIComponent(garageId)}/ws`,
      expiresAt: Date.now() + LIVE_TICKET_TTL_MS
    });
  });

  app.get('/api/live/garages/:garageId/ws', async (c) => {
    const upgrade = (c.req.header('upgrade') || '').toLowerCase();
    if (upgrade !== 'websocket') {
      return c.json({ success: false, error: 'WEBSOCKET_UPGRADE_REQUIRED' }, 426);
    }
    const secret = getSessionTokenSecret(c.env);
    if (!secret) return c.json({ success: false, error: 'SESSION_TOKEN_SECRET_MISSING' }, 503);
    const garageId = c.req.param('garageId');
    const ticket = c.req.query('ticket') || '';
    const claims = await verifyLiveTicket(ticket, secret, garageId);
    if (!claims) return c.json({ success: false, error: 'INVALID_LIVE_TICKET' }, 403);
    const rooms = c.env?.GARAGE_LIVE_ROOMS;
    if (!rooms) return c.json({ success: false, error: 'LIVE_ROOM_UNAVAILABLE' }, 503);
    const stub = rooms.get(rooms.idFromName(garageId));
    return stub.fetch('https://live-room/connect', { headers: { upgrade: 'websocket' } });
  });
}
