/**
 * Chip-box signatures — the bank's seal on an offline money box.
 *
 * A cut box travels to the garage phone and spends its chips with no server
 * in reach. The signature is what makes the settle endpoint able to tell a
 * real box from a forged one: payload = {boxId, garageId, deviceId, chips,
 * issuedAt}, sealed with the same SESSION_TOKEN_SECRET HMAC scheme the
 * Worker already uses for session tokens (no new secret, no new infra).
 *
 * The burned-chip list is NOT part of the signed payload — the server's own
 * box row is the authority on what was already settled; the signature only
 * proves the box was genuinely cut by the bank for this garage+device.
 */

import { getSessionTokenSecret } from './sessionTokens';

const ENCODER = new TextEncoder();
const MIN_CHIPS = 1;
const MAX_CHIPS = 1_000_000;

export interface ChipBoxPayload {
  boxId: string;
  garageId: string;
  deviceId: string;
  chips: number;
  issuedAt: number;
}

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
    for (let index = 0; index < bytes.length; index += 1) {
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

export function validateChipCount(chips: unknown): number | null {
  const value = Number(chips);
  if (!Number.isInteger(value) || value < MIN_CHIPS || value > MAX_CHIPS) return null;
  return value;
}

export async function mintChipBoxToken(
  payload: ChipBoxPayload,
  secret: string
): Promise<string> {
  const encodedPayload = toBase64Url(ENCODER.encode(JSON.stringify(payload)));
  const signature = await hmac(encodedPayload, secret);
  return `${encodedPayload}.${toBase64Url(signature)}`;
}

export async function verifyChipBoxToken(
  token: unknown,
  expected: ChipBoxPayload,
  secret: string
): Promise<boolean> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096) return false;
  const segments = token.split('.');
  if (segments.length !== 2) return false;
  const bytes = fromBase64Url(segments[0]);
  const signatureBytes = fromBase64Url(segments[1]);
  if (!bytes || !signatureBytes) return false;
  const expectedSignature = await hmac(segments[0], secret);
  if (!constantTimeEquals(signatureBytes, expectedSignature)) return false;
  try {
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as ChipBoxPayload;
    return (
      payload.boxId === expected.boxId &&
      payload.garageId === expected.garageId &&
      payload.deviceId === expected.deviceId &&
      payload.chips === expected.chips &&
      payload.issuedAt === expected.issuedAt
    );
  } catch {
    return false;
  }
}

export function resolveBoxSecret(env: any): string | null {
  return getSessionTokenSecret(env);
}
