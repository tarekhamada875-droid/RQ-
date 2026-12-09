/**
 * Tier 2 live-layer client contracts: WS URL resolution, the connect/reconnect
 * state machine (fresh 60s ticket per attempt, capped backoff, event
 * validation), and the event→garage patch (identity-scoped, server-verified).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GARAGE_LIVE_RECONNECT_BASE_MS,
  GARAGE_LIVE_RECONNECT_MAX_MS,
  applyLiveEventToGarage,
  connectGarageLiveRoom,
  resolveLiveWsUrl
} from '../services/garageLiveService';
import type { Garage } from '../types';

type Listener = (event?: MessageEvent) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  url: string;
  closed = false;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }

  getListenerCount(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }
}

const TICKETS = [{ ticket: 't1.a', wsPath: '/api/live/garages/g1/ws' }];

function makeHarness() {
  FakeWebSocket.instances = [];
  const statuses: string[] = [];
  const events: unknown[] = [];
  const mintTicket = vi.fn(async () => TICKETS[0]);
  const disconnect = connectGarageLiveRoom({
    garageId: 'g1',
    onEvent: (event) => events.push(event),
    onStatus: (status) => statuses.push(status),
    mintTicket,
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket
  });
  return { disconnect, statuses, events, mintTicket };
}

describe('resolveLiveWsUrl', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the same-origin ws on localhost dev', () => {
    vi.stubGlobal('location', { hostname: 'localhost', protocol: 'http:', host: 'localhost:3000' } as unknown as Location);
    expect(resolveLiveWsUrl('/api/live/garages/g1/ws')).toBe('ws://localhost:3000/api/live/garages/g1/ws');
  });

  it('maps the production REST origin to wss', () => {
    vi.stubGlobal('location', { hostname: 'rq-acg.pages.dev', protocol: 'https:', host: 'rq-acg.pages.dev' } as unknown as Location);
    expect(resolveLiveWsUrl('/api/live/garages/g1/ws')).toBe('wss://rq.tarekhamada875.workers.dev/api/live/garages/g1/ws');
  });
});

describe('applyLiveEventToGarage', () => {
  const baseGarage = {
    id: 'g1',
    carsInside: 5,
    todayCount: 9,
    todayRevenue: 100,
    totalRevenue: 500
  } as unknown as Garage;

  it('patches check-in counters and stamps server verification', () => {
    const next = applyLiveEventToGarage(baseGarage, {
      type: 'check-in', garageId: 'g1', carsInside: 6, dailyCount: 10, at: 't1'
    });
    expect(next).toMatchObject({ carsInside: 6, todayCount: 10, _liveEventAt: 't1' });
    expect(next?.totalRevenue).toBe(500);
  });

  it('patches check-out revenue counters', () => {
    const next = applyLiveEventToGarage(baseGarage, {
      type: 'check-out', garageId: 'g1', carsInside: 4, todayRevenue: 125, todayCount: 9, cost: 25, at: 't2'
    });
    expect(next).toMatchObject({ carsInside: 4, todayRevenue: 125, todayCount: 9 });
  });

  it('ignores events for a different garage and null state', () => {
    expect(applyLiveEventToGarage(baseGarage, { type: 'check-in', garageId: 'g2', carsInside: 1, at: 't3' })).toBe(baseGarage);
    expect(applyLiveEventToGarage(null, { type: 'check-in', garageId: 'g1', carsInside: 1, at: 't3' })).toBeNull();
  });
});

describe('connectGarageLiveRoom', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('mints a ticket, opens the room with it, and delivers valid events', async () => {
    const { events, mintTicket, statuses } = makeHarness();
    await vi.advanceTimersByTimeAsync(0);
    expect(mintTicket).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain('ticket=t1.a');

    FakeWebSocket.instances[0].emit('open');
    FakeWebSocket.instances[0].emit('message', JSON.stringify({ type: 'check-in', garageId: 'g1', carsInside: 7, dailyCount: 11, at: 't4' }));
    FakeWebSocket.instances[0].emit('message', 'not-json');
    FakeWebSocket.instances[0].emit('message', JSON.stringify({ type: 'check-in', garageId: 'g2', carsInside: 99, at: 't5' }));
    FakeWebSocket.instances[0].emit('message', JSON.stringify({ type: 'noise', garageId: 'g1' }));

    expect(events).toEqual([{ type: 'check-in', garageId: 'g1', carsInside: 7, dailyCount: 11, at: 't4' }]);
    expect(statuses).toContain('live');
  });

  it('reconnects with capped backoff and a fresh ticket after a close', async () => {
    const { mintTicket, statuses } = makeHarness();
    await vi.advanceTimersByTimeAsync(0);
    expect(mintTicket).toHaveBeenCalledTimes(1);

    FakeWebSocket.instances[0].emit('close');
    expect(statuses).toContain('reconnecting');
    await vi.advanceTimersByTimeAsync(GARAGE_LIVE_RECONNECT_BASE_MS);
    expect(mintTicket).toHaveBeenCalledTimes(2);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.instances[1].emit('close');
    await vi.advanceTimersByTimeAsync(GARAGE_LIVE_RECONNECT_BASE_MS * 2);
    expect(mintTicket).toHaveBeenCalledTimes(3);

    FakeWebSocket.instances[2].emit('close');
    FakeWebSocket.instances[3] = undefined as unknown as FakeWebSocket;
    // Cap check: after several failures the delay never exceeds the max.
    await vi.advanceTimersByTimeAsync(GARAGE_LIVE_RECONNECT_MAX_MS);
    expect(mintTicket.mock.calls.length).toBeGreaterThan(3);
  });

  it('schedules a reconnect when ticket minting fails, and stops cleanly on disconnect', async () => {
    FakeWebSocket.instances = [];
    const statuses: string[] = [];
    const mintTicket = vi.fn(async () => { throw new Error('LIVE_TICKET_FAILED'); });
    const disconnect = connectGarageLiveRoom({
      garageId: 'g1',
      onEvent: () => {},
      onStatus: (status) => statuses.push(status),
      mintTicket,
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(GARAGE_LIVE_RECONNECT_BASE_MS);
    expect(mintTicket).toHaveBeenCalledTimes(2);

    disconnect();
    await vi.advanceTimersByTimeAsync(GARAGE_LIVE_RECONNECT_MAX_MS * 5);
    expect(mintTicket).toHaveBeenCalledTimes(2);
  });

  it('is an inert no-op without a WebSocket implementation', () => {
    const disconnect = connectGarageLiveRoom({
      garageId: 'g1',
      onEvent: () => {},
      onStatus: () => {},
      mintTicket: async () => TICKETS[0],
      WebSocketImpl: undefined as unknown as typeof WebSocket
    });
    expect(typeof disconnect).toBe('function');
    expect(() => disconnect()).not.toThrow();
  });
});
