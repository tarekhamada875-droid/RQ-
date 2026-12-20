/**
 * Worker-issued session tokens — HMAC-SHA256 signed, WebCrypto only.
 *
 * Migration plan Phase 1 / PR 1 (2026-12-06): Firebase Auth is being removed
 * (F3). Firebase was only ever a token dispenser on top of the device-doc +
 * session_index model; this module replaces the dispenser. Tokens are minted
 * by the Worker on successful PIN login and verified by requireWorkerAuth.
 *
 * Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload))
 * — two dot-separated segments, so a session token is always distinguishable
 * from a three-segment Firebase JWT.
 *
 * The token is a credential, not the authorization record: the device session
 * doc remains the single source of truth (device-doc authority, 2026-11-13).
 * Verification therefore always continues into the existing session
 * resolution — revocation (isActive=false) and the 24h idle window are
 * enforced by the session doc exactly as before. iat/exp are Unix SECONDS to
 * match the PR-F auth-cache convention.
 */
export type SessionTokenRole = 'admin' | 'delegate' | 'garage' | 'worker' | 'viewer';

export interface SessionTokenClaims {
  uid: string;
  /**
   * 'worker' tokens are pre-login device credentials (PR 2): they carry no
   * role session, resolve to no device doc, and can only reach
   * /api/auth/verify-pin — the same inertness the Firebase anonymous token
   * had. All other roles are the post-login session roles.
   */
  role: SessionTokenRole;
  garageId: string | null;
  /** The client-generated sessionId — the device-doc key for this session. */
  deviceId: string;
  iat: number;
  exp: number;
}

/**
 * The one idle window every Worker session lives inside is 24h
 * (SESSION_IDLE_EXPIRY_MS), refreshed by heartbeats. The token expiry is only
 * a backstop on top of the session doc, so it is deliberately much longer
 * than the idle window: a device in continuous use keeps its session alive
 * indefinitely, and forcing a fresh PIN login once a month is the accepted
 * trade for stateless expiry. A revoked session dies immediately via the
 * session-doc check regardless of token validity.
 */
export const SESSION_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const MIN_SECRET_LENGTH = 32;
const ENCODER = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function getSessionTokenSecret(env: { SESSION_TOKEN_SECRET?: string } | null | undefined): string | null {
  const secret = String(env?.SESSION_TOKEN_SECRET || process.env.SESSION_TOKEN_SECRET || '');
  return secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

/**
 * A token in OUR wire format (two segments). Firebase JWTs have three
 * segments, so this reliably separates the two schemes during the Phase 1
 * transition — a two-segment token that fails HMAC is rejected, never
 * fallen through to Firebase verification.
 */
export function looksLikeSessionToken(token: string): boolean {
  const segments = token.split('.');
  return segments.length === 2 && segments[0].length > 0 && segments[1].length > 0;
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

export async function mintSessionToken(
  claims: { uid: string; role: SessionTokenRole; garageId?: string | null; deviceId: string },
  secret: string,
  ttlMs: number = SESSION_TOKEN_TTL_MS,
  nowMs: number = Date.now()
): Promise<string | null> {
  if (!claims.uid || !claims.deviceId || !claims.role) return null;
  const payload: SessionTokenClaims = {
    uid: claims.uid,
    role: claims.role,
    garageId: claims.garageId || null,
    deviceId: claims.deviceId,
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor((nowMs + ttlMs) / 1000)
  };
  const encodedPayload = toBase64Url(ENCODER.encode(JSON.stringify(payload)));
  const signature = await hmac(encodedPayload, secret);
  return `${encodedPayload}.${toBase64Url(signature)}`;
}

export async function verifySessionToken(
  token: string,
  secret: string,
  nowMs: number = Date.now()
): Promise<SessionTokenClaims | null> {
  if (!looksLikeSessionToken(token)) return null;
  const [encodedPayload, encodedSignature] = token.split('.');
  const payloadBytes = fromBase64Url(encodedPayload);
  const signatureBytes = fromBase64Url(encodedSignature);
  if (!payloadBytes || !signatureBytes) return null;
  const expectedSignature = await hmac(encodedPayload, secret);
  if (!constantTimeEquals(signatureBytes, expectedSignature)) return null;
  let claims: SessionTokenClaims | null;
  try {
    claims = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return null;
  }
  if (
    !claims
    || typeof claims.uid !== 'string' || claims.uid.length === 0
    || typeof claims.deviceId !== 'string' || claims.deviceId.length === 0
    || (claims.role !== 'admin' && claims.role !== 'delegate' && claims.role !== 'garage' && claims.role !== 'worker' && claims.role !== 'viewer')
    || typeof claims.iat !== 'number'
    || typeof claims.exp !== 'number'
  ) {
    return null;
  }
  if (claims.exp * 1000 <= nowMs) return null;
  return claims as SessionTokenClaims;
}
