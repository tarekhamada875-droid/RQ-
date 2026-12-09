/**
 * Tier 2 "GarageLiveRoom" (owner-approved design, 2026-12): a stateless
 * notification fan-out per garage. One Durable Object instance per garage
 * (idFromName(garageId)) holds hibernating WebSockets for that garage's
 * dashboards. After every successful check-in / check-out the Worker pings
 * the room with the numbers ALREADY in hand from the write-port result —
 * zero extra D1 reads. The room is a megaphone, not a notebook: it stores
 * nothing, D1 remains the single source of truth, and the client poll is
 * demoted to a slow truth-anchor fallback.
 *
 * Cost shape (the owner's forever rule): hibernating sockets cost nothing,
 * so an idle garage costs nothing and a busy garage costs only its real
 * car events.
 *
 * Auth: browsers cannot send an Authorization header on WebSocket
 * handshakes, so the client first exchanges its session token for a
 * short-lived single-purpose HMAC "live ticket" (POST /api/live/ticket,
 * same secret as session tokens, different purpose prefix) and presents it
 * as ?ticket= on the upgrade request. See server/workerLiveRoutes.ts.
 */

const ENCODER = new TextEncoder();

/** Live tickets are single-purpose and short: 60s to open the socket. */
export const LIVE_TICKET_TTL_MS = 60_000;

export interface LiveTicketClaims {
  v: 1;
  uid: string;
  role: string;
  garageId: string;
  exp: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function hmac(payload: string, secret: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, ENCODER.encode(payload));
  return new Uint8Array(signature);
}

function constantTimeEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index] ^ b[index];
  }
  return difference === 0;
}

export async function mintLiveTicket(
  claims: { uid: string; role: string; garageId: string },
  secret: string,
  ttlMs: number = LIVE_TICKET_TTL_MS,
  nowMs: number = Date.now()
): Promise<string | null> {
  if (!claims.uid || !claims.garageId || !claims.role) return null;
  const payload: LiveTicketClaims = {
    v: 1,
    uid: claims.uid,
    role: claims.role,
    garageId: claims.garageId,
    exp: nowMs + ttlMs
  };
  const encodedPayload = toBase64Url(ENCODER.encode(JSON.stringify(payload)));
  const signature = await hmac(`live-ticket:${encodedPayload}`, secret);
  return `${encodedPayload}.${toBase64Url(signature)}`;
}

/**
 * Verifies the ticket's HMAC, expiry, AND that it was issued for exactly
 * this garageId — a stolen ticket for garage A cannot open garage B's room.
 */
export async function verifyLiveTicket(
  ticket: string,
  secret: string,
  garageId: string,
  nowMs: number = Date.now()
): Promise<LiveTicketClaims | null> {
  const segments = ticket.split('.');
  if (segments.length !== 2 || !segments[0] || !segments[1]) return null;
  const payloadBytes = fromBase64Url(segments[0]);
  const signatureBytes = fromBase64Url(segments[1]);
  if (!payloadBytes || !signatureBytes) return null;
  const expectedSignature = await hmac(`live-ticket:${segments[0]}`, secret);
  if (!constantTimeEquals(signatureBytes, expectedSignature)) return null;
  let claims: any;
  try {
    claims = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return null;
  }
  if (
    !claims
    || claims.v !== 1
    || typeof claims.uid !== 'string' || claims.uid.length === 0
    || typeof claims.role !== 'string' || claims.role.length === 0
    || typeof claims.garageId !== 'string' || claims.garageId.length === 0
    || typeof claims.exp !== 'number'
  ) {
    return null;
  }
  if (claims.exp <= nowMs) return null;
  if (claims.garageId !== garageId) return null;
  return claims as LiveTicketClaims;
}

export interface GarageLiveRoomWebSocket {
  send(data: string): void;
}

export interface GarageLiveRoomState {
  acceptWebSocket(ws: GarageLiveRoomWebSocket): void;
  getWebSockets(): GarageLiveRoomWebSocket[];
}

export interface GarageLiveRoomNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}

/**
 * The one message shape the room fans out. `at` is the Worker-side event
 * time (ISO); the client stamps its own receivedAt for freshness display.
 */
export interface GarageLiveEvent {
  type: 'check-in' | 'check-out';
  garageId: string;
  carsInside: number;
  at: string;
  [key: string]: unknown;
}

function toCount(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function buildCheckInLiveEvent(garageId: string, resultData: Record<string, unknown>, nowMs: number = Date.now()): GarageLiveEvent {
  const vehicle = (resultData?.vehicle ?? {}) as Record<string, unknown>;
  return {
    type: 'check-in',
    garageId,
    carsInside: toCount(resultData?.carsInside),
    dailyCount: toCount(resultData?.dailyCount),
    vehicle: {
      plateNumber: typeof vehicle.plateNumber === 'string' ? vehicle.plateNumber : '',
      type: vehicle.type === 'overnight' ? 'overnight' : 'hourly',
      entryTime: typeof vehicle.entryTime === 'string' ? vehicle.entryTime : new Date(nowMs).toISOString(),
      isSubscriber: Boolean(vehicle.isSubscriber)
    },
    at: new Date(nowMs).toISOString()
  };
}

export function buildCheckOutLiveEvent(garageId: string, resultData: Record<string, unknown>, nowMs: number = Date.now()): GarageLiveEvent {
  return {
    type: 'check-out',
    garageId,
    carsInside: toCount(resultData?.carsInside),
    todayRevenue: toCount(resultData?.todayRevenue),
    todayCount: toCount(resultData?.todayCount),
    cost: toCount(resultData?.cost),
    at: new Date(nowMs).toISOString()
  };
}

declare const WebSocketPair: { new(): { 0: unknown; 1: unknown } };

/**
 * The room itself. Connect path (`/connect`, forwarded by the Worker after
 * ticket verification) accepts the socket into Hibernation. Broadcast path
 * (`/broadcast`, Worker-only — DO stubs are not publicly routable) sends the
 * event to every connected socket. Client messages are ignored except a
 * literal 'ping' → 'pong' heartbeat.
 */
export class GarageLiveRoomDurableObject {
  constructor(private readonly state: GarageLiveRoomState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/connect') {
      if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
        return jsonResponse({ success: false, error: 'WEBSOCKET_UPGRADE_REQUIRED' }, 426);
      }
      if (typeof WebSocketPair === 'undefined') {
        return jsonResponse({ success: false, error: 'LIVE_ROOM_UNAVAILABLE' }, 503);
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[0] as GarageLiveRoomWebSocket);
      return new Response(null, { status: 101, webSocket: pair[1] } as ResponseInit);
    }
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      let event: unknown;
      try {
        event = await request.json();
      } catch {
        return jsonResponse({ success: false, error: 'INVALID_JSON' }, 400);
      }
      const sockets = this.state.getWebSockets();
      let delivered = 0;
      for (const socket of sockets) {
        try {
          socket.send(JSON.stringify(event));
          delivered += 1;
        } catch {
          // A dead socket must never break the fan-out to the others.
        }
      }
      return jsonResponse({ success: true, delivered });
    }
    return jsonResponse({ success: false, error: 'NOT_FOUND' }, 404);
  }

  async webSocketMessage(ws: GarageLiveRoomWebSocket, message: unknown): Promise<void> {
    if (message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // Best-effort heartbeat only.
      }
    }
  }

  async webSocketClose(): Promise<void> {
    // Hibernation removes the socket automatically; nothing to persist.
  }

  async webSocketError(): Promise<void> {
    // Same as close — the runtime cleans up.
  }
}

function jsonResponse(body: Record<string, unknown>, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

/**
 * Fire-and-forget room ping. Best-effort by design: a missing binding
 * (local dev harness, some test environments) or a dead room must never
 * block or fail the money operation that produced the event.
 */
export async function notifyGarageLiveRoom(
  env: { GARAGE_LIVE_ROOMS?: GarageLiveRoomNamespace } | null | undefined,
  garageId: string,
  event: GarageLiveEvent
): Promise<void> {
  if (!env?.GARAGE_LIVE_ROOMS || !garageId) return;
  try {
    const rooms = env.GARAGE_LIVE_ROOMS;
    const stub = rooms.get(rooms.idFromName(garageId));
    await stub.fetch('https://live-room/broadcast', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event)
    });
  } catch {
    // Live fan-out is additive; D1 already recorded the truth.
  }
}

type LiveNotifyContext = {
  env?: { GARAGE_LIVE_ROOMS?: GarageLiveRoomNamespace };
  executionCtx?: { waitUntil(promise: Promise<unknown>): void };
};

/**
 * Route-handler glue: uses waitUntil when the runtime provides it (Workers)
 * so the response is never delayed; falls back to floating the promise in
 * environments without an execution context (tests, Node harness).
 */
export function scheduleGarageLiveNotify(context: unknown, garageId: string, event: GarageLiveEvent): void {
  const typed = context as LiveNotifyContext;
  const env = typed?.env;
  if (!env?.GARAGE_LIVE_ROOMS || !garageId) return;
  try {
    const executionCtx = (typed as { executionCtx?: { waitUntil(p: Promise<unknown>): void } }).executionCtx;
    if (executionCtx?.waitUntil) {
      executionCtx.waitUntil(notifyGarageLiveRoom(env, garageId, event));
      return;
    }
  } catch {
    // Hono throws when no execution context exists — fall through.
  }
  void notifyGarageLiveRoom(env, garageId, event);
}
