/**
 * Tier 2 live layer, client half (owner-approved design, 2026-12): a
 * WebSocket connection to the garage's GarageLiveRoomDurableObject.
 *
 * The server pings this room with the numbers already confirmed in D1 after
 * every check-in / check-out (see server/workerLiveRoom.ts). The client
 * applies those numbers to the dashboard state instantly and stamps them
 * server-verified. The 90s poll in garageService is demoted to a 5-minute
 * truth anchor — the live room is the fast path, the poll is the safety net,
 * D1 stays the single source of truth.
 *
 * Auth: browsers cannot set an Authorization header on a WebSocket, so each
 * connection first exchanges the session for a 60s single-purpose live
 * ticket (POST /api/live/ticket). A dropped socket reconnects with capped
 * exponential backoff and a fresh ticket. Every failure mode is silent:
 * a dead room only costs us the fast path, never the truth.
 */

import { apiFetch } from '../api/apiClient';
import { getApiUrl } from '../api/apiUrl';
import type { Garage } from '../types';

export type GarageLiveStatus = 'connecting' | 'live' | 'reconnecting';

export interface GarageLiveEvent {
  type: 'check-in' | 'check-out';
  garageId: string;
  carsInside: number;
  at: string;
  [key: string]: unknown;
}

interface TicketResponse {
  success: boolean;
  ticket?: string;
  wsPath?: string;
  error?: string;
}

export const GARAGE_LIVE_RECONNECT_BASE_MS = 1_000;
export const GARAGE_LIVE_RECONNECT_MAX_MS = 60_000;

/**
 * Derives the WS origin from the same backend URL the REST client uses
 * (apiUrl.ts): production wss://<worker>, localhost ws://<location.host>.
 */
export function resolveLiveWsUrl(wsPath: string): string {
  if (typeof window !== 'undefined' && window.location) {
    const currentHost = (window.location.hostname || '').toLowerCase();
    if (currentHost === 'localhost' || currentHost === '127.0.0.1') {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${protocol}//${window.location.host}${wsPath}`;
    }
  }
  const base = getApiUrl('/api/health');
  const origin = base.replace(/\/api\/health$/, '');
  return `${origin.replace(/^http/, 'ws')}${wsPath}`;
}

type WebSocketCtor = new (url: string) => WebSocket;

interface SocketLike {
  close(): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: 'error', listener: () => void): void;
}

/**
 * Opens the garage's live room and keeps it alive until the returned
 * disconnect is called. One connection at a time per call site; the caller
 * re-invokes on identity change (garage switch → cleanup → fresh connect).
 */
export function connectGarageLiveRoom(options: {
  garageId: string;
  onEvent: (event: GarageLiveEvent) => void;
  onStatus: (status: GarageLiveStatus) => void;
  mintTicket?: () => Promise<{ ticket: string; wsPath: string }>;
  WebSocketImpl?: WebSocketCtor;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}): () => void {
  const {
    garageId,
    onEvent,
    onStatus,
    mintTicket = defaultMintTicket,
    WebSocketImpl = (globalThis as { WebSocket?: WebSocketCtor }).WebSocket as WebSocketCtor,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout
  } = options;

  if (!garageId || typeof WebSocketImpl !== 'function') {
    return () => {};
  }

  let closed = false;
  let socket: SocketLike | null = null;
  let reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const clearSocket = () => {
    if (socket) {
      try {
        socket.close();
      } catch {
        // Already closing/closed.
      }
      socket = null;
    }
  };

  const scheduleReconnect = () => {
    if (closed) return;
    const delay = Math.min(GARAGE_LIVE_RECONNECT_BASE_MS * 2 ** attempt, GARAGE_LIVE_RECONNECT_MAX_MS);
    attempt += 1;
    onStatus('reconnecting');
    reconnectHandle = setTimeoutFn(() => {
      reconnectHandle = null;
      void open();
    }, delay);
  };

  const open = async () => {
    if (closed) return;
    onStatus(attempt === 0 ? 'connecting' : 'reconnecting');
    let ticket: string;
    let wsPath: string;
    try {
      const minted = await mintTicket();
      ticket = minted.ticket;
      wsPath = minted.wsPath;
    } catch {
      scheduleReconnect();
      return;
    }
    if (closed) return;
    try {
      socket = new WebSocketImpl(`${resolveLiveWsUrl(wsPath)}?ticket=${encodeURIComponent(ticket)}`) as unknown as SocketLike;
    } catch {
      scheduleReconnect();
      return;
    }
    socket.addEventListener('open', () => {
      attempt = 0;
      onStatus('live');
    });
    socket.addEventListener('message', (event: MessageEvent) => {
      try {
        const parsed = JSON.parse(String(event.data)) as GarageLiveEvent;
        if (!parsed || (parsed.type !== 'check-in' && parsed.type !== 'check-out')) return;
        if (parsed.garageId !== garageId) return;
        onEvent(parsed);
      } catch {
        // Non-JSON frame — ignore; the room only sends our event JSON.
      }
    });
    socket.addEventListener('close', () => {
      socket = null;
      scheduleReconnect();
    });
    socket.addEventListener('error', () => {
      // The close event always follows; nothing to do here.
    });
  };

  void open();

  return () => {
    closed = true;
    if (reconnectHandle) clearTimeoutFn(reconnectHandle);
    clearSocket();
  };
}

async function defaultMintTicket(): Promise<{ ticket: string; wsPath: string }> {
  const body = await apiFetch<TicketResponse>('/api/live/ticket', { method: 'POST' });
  if (!body?.success || !body.ticket || !body.wsPath) {
    throw new Error(body?.error || 'LIVE_TICKET_FAILED');
  }
  return { ticket: body.ticket, wsPath: body.wsPath };
}

/**
 * Applies one server-confirmed live event onto the garage state. The event
 * carries numbers read straight from D1 after the write committed — they are
 * at least as fresh as anything the dashboard holds, so they overwrite
 * directly (no optimistic-guard dance). The stamp marks the state as
 * server-verified at that moment.
 */
export function applyLiveEventToGarage(garage: Garage | null, event: GarageLiveEvent): Garage | null {
  if (!garage || event.garageId !== garage.id) return garage;
  const patch: Partial<Garage> & Record<string, unknown> = {
    carsInside: Number(event.carsInside ?? garage.carsInside ?? 0)
  };
  if (event.type === 'check-in' && event.dailyCount !== undefined) {
    patch.todayCount = Number(event.dailyCount);
  }
  if (event.type === 'check-out') {
    if (event.todayRevenue !== undefined) patch.todayRevenue = Number(event.todayRevenue);
    if (event.todayCount !== undefined) patch.todayCount = Number(event.todayCount);
  }
  return {
    ...garage,
    ...patch,
    _liveEventAt: event.at
  } as Garage;
}
