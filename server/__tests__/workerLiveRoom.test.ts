/**
 * Tier 2 live-room unit contracts: ticket mint/verify (HMAC, expiry, garage
 * binding), the DO broadcast fan-out, event builders, and the best-effort
 * notify glue. WebSocket upgrade itself needs the Workers runtime
 * (WebSocketPair) and is covered by CI/E2E, not this Node harness.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  GarageLiveRoomDurableObject,
  buildCheckInLiveEvent,
  buildCheckOutLiveEvent,
  mintLiveTicket,
  notifyGarageLiveRoom,
  scheduleGarageLiveNotify,
  verifyLiveTicket,
  type GarageLiveRoomState,
  type GarageLiveRoomWebSocket
} from '../workerLiveRoom';

const SECRET = 'test-secret-for-live-tickets-0123456789abcdef';

describe('live tickets', () => {
  it('round-trips a minted ticket for the same garage', async () => {
    const ticket = await mintLiveTicket({ uid: 'u1', role: 'garage', garageId: 'g1' }, SECRET, 60_000, 1_000);
    const claims = await verifyLiveTicket(ticket!, SECRET, 'g1', 2_000);
    expect(claims).toMatchObject({ v: 1, uid: 'u1', role: 'garage', garageId: 'g1' });
    expect(claims!.exp).toBe(61_000);
  });

  it('rejects an expired ticket', async () => {
    const ticket = await mintLiveTicket({ uid: 'u1', role: 'garage', garageId: 'g1' }, SECRET, 60_000, 0);
    expect(await verifyLiveTicket(ticket!, SECRET, 'g1', 60_001)).toBeNull();
  });

  it('rejects a ticket presented to a different garage', async () => {
    const ticket = await mintLiveTicket({ uid: 'u1', role: 'garage', garageId: 'g1' }, SECRET);
    expect(await verifyLiveTicket(ticket!, SECRET, 'g2')).toBeNull();
  });

  it('rejects a tampered payload and a wrong secret', async () => {
    const ticket = await mintLiveTicket({ uid: 'u1', role: 'garage', garageId: 'g1' }, SECRET);
    const [payload] = ticket!.split('.');
    const forged = `${payload}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    expect(await verifyLiveTicket(forged, SECRET, 'g1')).toBeNull();
    expect(await verifyLiveTicket(ticket!, 'other-secret-0123456789-0123456789', 'g1')).toBeNull();
    expect(await verifyLiveTicket('garbage', SECRET, 'g1')).toBeNull();
  });

  it('refuses to mint without uid/role/garageId', async () => {
    expect(await mintLiveTicket({ uid: '', role: 'garage', garageId: 'g1' }, SECRET)).toBeNull();
    expect(await mintLiveTicket({ uid: 'u1', role: '', garageId: 'g1' }, SECRET)).toBeNull();
    expect(await mintLiveTicket({ uid: 'u1', role: 'garage', garageId: '' }, SECRET)).toBeNull();
  });
});

class FakeSocket implements GarageLiveRoomWebSocket {
  sent: string[] = [];
  send(data: string): void { this.sent.push(data); }
}

class FakeRoomState implements GarageLiveRoomState {
  readonly sockets: GarageLiveRoomWebSocket[] = [];
  accepted: GarageLiveRoomWebSocket[] = [];
  acceptWebSocket(ws: GarageLiveRoomWebSocket): void { this.accepted.push(ws); }
  getWebSockets(): GarageLiveRoomWebSocket[] { return this.sockets; }
}

describe('GarageLiveRoomDurableObject', () => {
  it('broadcasts one JSON event to every connected socket and reports the count', async () => {
    const state = new FakeRoomState();
    state.sockets.push(new FakeSocket(), new FakeSocket(), new FakeSocket());
    const room = new GarageLiveRoomDurableObject(state);
    const response = await room.fetch(new Request('https://live-room/broadcast', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'check-in', garageId: 'g1', carsInside: 3, at: 'now' })
    }));
    const body = await response.json() as { success: boolean; delivered: number };
    expect(body).toEqual({ success: true, delivered: 3 });
    for (const socket of state.sockets) {
      expect(JSON.parse((socket as FakeSocket).sent[0])).toMatchObject({ type: 'check-in', carsInside: 3 });
    }
  });

  it('keeps fanning out when one socket throws, and rejects malformed input', async () => {
    const state = new FakeRoomState();
    const healthy = new FakeSocket();
    state.sockets.push({
      send(): void { throw new Error('dead socket'); }
    }, healthy);
    const room = new GarageLiveRoomDurableObject(state);
    const response = await room.fetch(new Request('https://live-room/broadcast', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'check-out', garageId: 'g1', at: 'now' })
    }));
    const body = await response.json() as { delivered: number };
    expect(body.delivered).toBe(1);
    expect(healthy.sent).toHaveLength(1);

    const bad = await room.fetch(new Request('https://live-room/broadcast', { method: 'POST', body: 'not-json' }));
    expect(bad.status).toBe(400);
    const missing = await room.fetch(new Request('https://live-room/unknown', { method: 'POST' }));
    expect(missing.status).toBe(404);
  });

  it('refuses a non-upgrade /connect request', async () => {
    const room = new GarageLiveRoomDurableObject(new FakeRoomState());
    const response = await room.fetch(new Request('https://live-room/connect'));
    expect(response.status).toBe(426);
  });

  it('answers a ping message with pong', async () => {
    const socket = new FakeSocket();
    const room = new GarageLiveRoomDurableObject(new FakeRoomState());
    await room.webSocketMessage(socket, 'ping');
    await room.webSocketMessage(socket, 'noise');
    expect(socket.sent).toEqual(['pong']);
  });
});

describe('live event builders', () => {
  it('extracts check-in numbers defensively from write-port resultData', () => {
    const event = buildCheckInLiveEvent('g1', {
      carsInside: 7,
      dailyCount: 12,
      vehicle: { plateNumber: 'س ع د 123', type: 'hourly', entryTime: '2026-12-10T10:00:00.000Z', isSubscriber: 0, staffName: 'someone' }
    }, 1_000);
    expect(event).toEqual({
      type: 'check-in',
      garageId: 'g1',
      carsInside: 7,
      dailyCount: 12,
      vehicle: { plateNumber: 'س ع د 123', type: 'hourly', entryTime: '2026-12-10T10:00:00.000Z', isSubscriber: false },
      at: new Date(1_000).toISOString()
    });
  });

  it('extracts check-out numbers and never leaks staff identity', () => {
    const event = buildCheckOutLiveEvent('g1', { carsInside: '4', todayRevenue: '150', todayCount: 9, cost: '25', totalRevenue: 9_999 }, 2_000);
    expect(event).toMatchObject({ type: 'check-out', carsInside: 4, todayRevenue: 150, todayCount: 9, cost: 25 });
    expect(JSON.stringify(event)).not.toContain('staff');
  });

  it('tolerates missing fields without throwing', () => {
    expect(buildCheckInLiveEvent('g1', {}, 0).carsInside).toBe(0);
    expect(buildCheckOutLiveEvent('g1', null as unknown as Record<string, unknown>, 0).cost).toBe(0);
  });
});

class CapturingRoomsNamespace {
  lastBody: string | null = null;
  idFromName(name: string): string { return name; }
  get() {
    return {
      fetch: async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        this.lastBody = init?.body as string;
        return new Response(JSON.stringify({ success: true, delivered: 1 }), { status: 200 });
      }
    };
  }
}

describe('notify + schedule glue', () => {
  let rooms: CapturingRoomsNamespace;

  beforeEach(() => {
    rooms = new CapturingRoomsNamespace();
  });

  it('sends the event through the room stub', async () => {
    await notifyGarageLiveRoom({ GARAGE_LIVE_ROOMS: rooms as never }, 'g1', buildCheckInLiveEvent('g1', { carsInside: 1 }, 0));
    expect(rooms.lastBody).toBeTruthy();
    expect(JSON.parse(rooms.lastBody!).type).toBe('check-in');
  });

  it('is a silent no-op without a binding or garageId', async () => {
    await expect(notifyGarageLiveRoom({}, 'g1', buildCheckInLiveEvent('g1', {}, 0))).resolves.toBeUndefined();
    await expect(notifyGarageLiveRoom({ GARAGE_LIVE_ROOMS: rooms as never }, '', buildCheckInLiveEvent('g1', {}, 0))).resolves.toBeUndefined();
    expect(rooms.lastBody).toBeNull();
  });

  it('never throws when the room stub fails', async () => {
    const failing = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (): Promise<Response> => { throw new Error('room down'); }
      })
    };
    await expect(notifyGarageLiveRoom({ GARAGE_LIVE_ROOMS: failing as never }, 'g1', buildCheckOutLiveEvent('g1', {}, 0))).resolves.toBeUndefined();
  });

  it('schedules via waitUntil when an execution context exists', () => {
    const waited: Promise<unknown>[] = [];
    scheduleGarageLiveNotify(
      { env: { GARAGE_LIVE_ROOMS: rooms as never }, executionCtx: { waitUntil: (p: Promise<unknown>) => waited.push(p) } },
      'g1',
      buildCheckInLiveEvent('g1', { carsInside: 2 }, 0)
    );
    expect(waited).toHaveLength(1);
    return waited[0].then(() => {
      expect(rooms.lastBody).toBeTruthy();
    });
  });
});
