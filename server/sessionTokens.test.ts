import { describe, expect, it } from 'vitest';
import {
  SESSION_TOKEN_TTL_MS,
  looksLikeSessionToken,
  mintSessionToken,
  verifySessionToken,
} from './sessionTokens';

const SECRET = 'unit-test-secret-that-is-long-enough-32ch';
const DAY_MS = 24 * 60 * 60 * 1000;

const claims = { uid: 'uid-1', role: 'admin' as const, garageId: null, deviceId: 'device-1' };
const garageClaims = { uid: 'uid-1', role: 'garage' as const, garageId: 'garage-1', deviceId: 'device-1' };

describe('Worker session tokens', () => {
  it('round-trips a minted token', async () => {
    const token = await mintSessionToken(garageClaims, SECRET, SESSION_TOKEN_TTL_MS, 1_700_000_000_000);
    expect(token).toBeTruthy();
    expect(looksLikeSessionToken(token!)).toBe(true);

    const verified = await verifySessionToken(token!, SECRET, 1_700_000_000_000 + DAY_MS);
    expect(verified).toMatchObject({
      uid: 'uid-1',
      role: 'garage',
      garageId: 'garage-1',
      deviceId: 'device-1',
      iat: 1_700_000_000,
      exp: Math.floor((1_700_000_000_000 + SESSION_TOKEN_TTL_MS) / 1000)
    });
  });

  it('defaults the TTL to the 30-day backstop', async () => {
    const token = await mintSessionToken(claims, SECRET);
    const verified = await verifySessionToken(token!, SECRET);
    expect(verified!.exp - verified!.iat).toBe(Math.floor(SESSION_TOKEN_TTL_MS / 1000));
  });

  it('rejects a tampered payload', async () => {
    const token = await mintSessionToken(claims, SECRET);
    const [payload, signature] = token!.split('.');
    const forged = Buffer.from(JSON.stringify({ uid: 'attacker', role: 'admin', garageId: null, deviceId: 'device-1', iat: 1, exp: 99999999999 })).toString('base64url');
    expect(await verifySessionToken(`${forged}.${signature}`, SECRET)).toBeNull();

    const resignPayload = Buffer.from(JSON.stringify({ uid: 'uid-1', role: 'admin', garageId: null, deviceId: 'device-1', iat: 1, exp: 99999999999 })).toString('base64url');
    expect(await verifySessionToken(`${resignPayload}.${signature}`, SECRET)).toBeNull();
    expect(await verifySessionToken(`${payload}.${signature}`, SECRET)).toBeTruthy();
  });

  it('rejects a wrong signing secret', async () => {
    const token = await mintSessionToken(claims, SECRET);
    expect(await verifySessionToken(token!, 'another-secret-that-is-long-enough-32')).toBeNull();
  });

  it('rejects an expired token', async () => {
    const token = await mintSessionToken(claims, SECRET, 1000, 1_700_000_000_000);
    expect(await verifySessionToken(token!, SECRET, 1_700_000_000_000)).not.toBeNull();
    expect(await verifySessionToken(token!, SECRET, 1_700_000_000_000 + 2000)).toBeNull();
  });

  it('does not expire a garage token by age while its D1 session remains authoritative', async () => {
    const token = await mintSessionToken(garageClaims, SECRET, 1000, 1_700_000_000_000);
    expect(await verifySessionToken(token!, SECRET, 1_700_000_000_000 + 2000)).toMatchObject({ role: 'garage' });
  });

  it('rejects malformed input', async () => {
    expect(await verifySessionToken('', SECRET)).toBeNull();
    expect(await verifySessionToken('garbage', SECRET)).toBeNull();
    expect(await verifySessionToken('a.b.c', SECRET)).toBeNull();
    expect(await verifySessionToken('not-base64!! .not-base64!!', SECRET)).toBeNull();

    const token = await mintSessionToken(claims, SECRET);
    const [, signature] = token!.split('.');
    const badJson = Buffer.from('not json').toString('base64url');
    expect(await verifySessionToken(`${badJson}.${signature}`, SECRET)).toBeNull();

    const missingFields = Buffer.from(JSON.stringify({ uid: 'uid-1' })).toString('base64url');
    expect(await verifySessionToken(`${missingFields}.${signature}`, SECRET)).toBeNull();

    const badRole = Buffer.from(JSON.stringify({ ...claims, iat: 1, exp: 99999999999, role: 'worker' })).toString('base64url');
    expect(await verifySessionToken(`${badRole}.${signature}`, SECRET)).toBeNull();
  });

  it('refuses to mint without the required claims', async () => {
    expect(await mintSessionToken({ ...claims, uid: '' }, SECRET)).toBeNull();
    expect(await mintSessionToken({ ...claims, deviceId: '' }, SECRET)).toBeNull();
  });

  it('distinguishes session tokens from legacy JWTs by segment count', () => {
    expect(looksLikeSessionToken('abc.def')).toBe(true);
    expect(looksLikeSessionToken('header.payload.signature')).toBe(false);
    expect(looksLikeSessionToken('.def')).toBe(false);
    expect(looksLikeSessionToken('abc.')).toBe(false);
  });
});
