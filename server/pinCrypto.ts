/**
 * PIN cryptography helpers — hashing, verification, and digit normalization.
 *
 * Contains the scrypt-based hashing and verification logic for PIN credentials.
 */
import crypto from 'crypto';

export function normalizeDigits(str: string): string {
  if (!str) return '';
  return String(str)
    .replace(/[٠۰]/g, '0')
    .replace(/[١۱]/g, '1')
    .replace(/[٢۲]/g, '2')
    .replace(/[٣۳]/g, '3')
    .replace(/[٤۴]/g, '4')
    .replace(/[٥۵]/g, '5')
    .replace(/[٦۶]/g, '6')
    .replace(/[٧۷]/g, '7')
    .replace(/[٨۸]/g, '8')
    .replace(/[٩۹]/g, '9');
}

export function cleanPin(raw: any): string {
  return normalizeDigits(String(raw || '')).replace(/\D/g, '');
}

/**
 * Normalizes a phone number for storage and lookup. Keeps the leading `+`
 * (if present) and digits only — strips spaces, dashes, parens, etc.
 *
 * Audit ref: Phase 1 / N9 (consolidated audit, 2026-11-06).
 *
 * The previous delegate-login path used `cleanPin(credentials.phone)` which
 * strips ALL non-digits including `+`. This meant a delegate who registered
 * with `+20 100 123 4567` (normalized by the client's `normalizePhone` to
 * `+201001234567`) could not log in, because the server's `cleanPin` would
 * produce `201001234567` (no `+`) and the lookup would miss the stored doc.
 *
 * Now both client (`src/utils/plates.ts:normalizePhone`) and server use
 * the same rule: keep `+` and digits, strip everything else.
 */
export function normalizePhone(raw: any): string {
  return normalizeDigits(String(raw || '').trim()).replace(/[^\d+]/g, '');
}

// ── PIN lookup salt ────────────────────────────────────────────────────────
//
// SECURITY NOTE: this salt is public knowledge (it ships in source), so an
// attacker who reads a pinLookupHash could precompute rainbow tables over the
// 100,000 5-digit PIN space. This is accepted because pinLookupHash values
// live only in the server-only private_pins / pin_reservations / retired_pins
// D1 tables, are never logged, and are never returned by any route. The
// browser has zero direct database access since the BFF boundary (PRs
// #926–#934), so no client can ever read these values. The credential itself
// (private_pins.pin) is a per-PIN uniquely-salted scrypt hash and is not
// weakened by this salt.
//
// This value is the lookup index for every existing PIN — changing it would
// silently break all PIN logins. Never change it.
const PIN_LOOKUP_SALT = 'ark_garage_secure_pin_lookup_salt_v2';

export function hashPinWithUniqueSalt(cleanPinStr: string, saltHex?: string): string {
  if (!cleanPinStr) return '';
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const actualSaltHex = salt.toString('hex');
  const N = 16384;
  const r = 8;
  const p = 1;
  const derived = crypto.scryptSync(cleanPinStr, salt, 32, { N, r, p }).toString('hex');
  return `$scrypt$N=${N},r=${r},p=${p}$${actualSaltHex}$${derived}`;
}

// PERF (owner debug audit 2026-11-17, finding F3): both lookup-hash functions
// run scryptSync (N=16384), which costs ~100ms+ of CPU inside a Workers
// isolate. The availability check and the PIN login flow each recomputed the
// SAME hash up to 6-7 times per request (once per queried collection plus the
// retirement check), burning ~1.1s of pure CPU on
// /api/auth/check-pin-availability (measured serverMs=1145). scrypt is
// deterministic for a fixed (pin, salt) pair, so lookup hashes are memoized
// in a bounded per-isolate map. Only LOOKUP hashes are cached — the values
// already stored as Firestore doc ids in pin_reservations/ — never password
// verification hashes, which use a unique random salt per PIN. Cache keys are
// fast SHA-256 digests of (salt|pin), so raw PINs never linger in memory.
const lookupHashCache = new Map<string, string>();
const LOOKUP_HASH_CACHE_MAX = 2000;

function memoizeLookupHash(cacheKey: string, compute: () => string): string {
  const cached = lookupHashCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const value = compute();
  while (lookupHashCache.size >= LOOKUP_HASH_CACHE_MAX) {
    const oldest = lookupHashCache.keys().next().value;
    if (oldest === undefined) break;
    lookupHashCache.delete(oldest);
  }
  lookupHashCache.set(cacheKey, value);
  return value;
}

function cacheKeyFor(cleanPinStr: string): string {
  return crypto.createHash('sha256').update(cleanPinStr).digest('hex');
}

// Test-only: reset the memo cache (salt-rotation tests recompute from scratch).
export function __resetLookupHashCacheForTests(): void {
  lookupHashCache.clear();
}

/**
 * Computes the deterministic lookup hash used as the private_pins /
 * pin_reservations / retired_pins document index for a PIN.
 */
export function computeLookupHash(cleanPinStr: string): string {
  if (!cleanPinStr) return '';
  return memoizeLookupHash(cacheKeyFor(cleanPinStr), () => crypto.scryptSync(cleanPinStr, PIN_LOOKUP_SALT, 32).toString('hex'));
}

// ── Fast-PIN fingerprint (owner-approved B1, 2026-12-10) ───────────────────
//
// The login path costs ~2x scryptSync(N=16384) per attempt on a cold isolate
// (~200ms CPU): once for the lookup hash and once for the unique-salt
// verification. This fingerprint is an indexed lookup ACCELERATOR for login:
// when it matches, both scrypt runs are skipped (microseconds of CPU via
// HMAC-SHA256 keyed by the server secret). When it is missing, malformed, or
// does not match, the login falls back to the full scrypt path — the scrypt
// hash remains the credential of record and is still verified on that
// fallback path.
//
// SECURITY MODEL (owner decision): a 5-digit PIN has 100,000 combinations, so
// the real brute-force defense is the DO rate limiter (5/min/IP), not scrypt.
// What the fingerprint changes is which artifacts are useful after a breach:
// an attacker with ONLY the DB cannot build a PIN table from pinFastHash
// values (they are secret-keyed). An attacker with the DB AND the
// session-token secret can brute-force offline — the same classes of attacker
// can already forge session tokens directly, so this adds no new worst-case
// capability. Domain separation ('rq:pin-fast-hash:v1') keeps the fast hash
// from colliding with any other HMAC use of the same secret.
//
// The secret is the existing SESSION_TOKEN_SECRET (guaranteed by the deploy
// pipeline). Rotating it invalidates every stored fingerprint at once — the
// login flow degrades to the scrypt path and re-fingerprints on the next
// successful login (upgrade-on-login), so rotation never locks anyone out.
const PIN_FAST_HASH_DOMAIN = 'rq:pin-fast-hash:v1';

export function computePinFastHash(cleanPinStr: string, secret: string): string {
  if (!cleanPinStr || !secret) return '';
  return crypto
    .createHmac('sha256', secret)
    .update(`${PIN_FAST_HASH_DOMAIN}:${cleanPinStr}`)
    .digest('hex');
}

export function verifyPinFastHashMatch(inputCleanPin: string, storedFastHash: any, secret: string): boolean {
  if (!inputCleanPin || !secret || storedFastHash === undefined || storedFastHash === null) return false;
  const strVal = String(storedFastHash);
  // Only 64-hex-char values are fingerprints; anything else is legacy data.
  if (!/^[0-9a-f]{64}$/i.test(strVal)) return false;
  return safeCompare(computePinFastHash(inputCleanPin, secret), strVal);
}

function safeCompare(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a.toLowerCase());
  const bufB = Buffer.from(b.toLowerCase());
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyScryptHash(inputCleanPin: string, scryptStr: string): boolean {
  try {
    const parts = scryptStr.split('$');
    if (parts.length >= 5 && parts[1] === 'scrypt') {
      const paramStr = parts[2];
      const saltHex = parts[3];
      const expectedHash = parts[4];
      const params: Record<string, number> = {};
      paramStr.split(',').forEach(p => {
        const [k, v] = p.split('=');
        if (k && v) params[k] = parseInt(v, 10);
      });
      const N = params.N || 16384;
      const r = params.r || 8;
      const p = params.p || 1;
      const salt = Buffer.from(saltHex, 'hex');
      const derived = crypto.scryptSync(inputCleanPin, salt, 32, { N, r, p }).toString('hex');
      return safeCompare(derived, expectedHash);
    }
  } catch (e) {
    console.error('[Server Auth] Error verifying scrypt hash:', e);
  }
  return false;
}

export function verifySingleFieldValue(inputCleanPin: string, storedVal: any): { matches: boolean } {
  if (!inputCleanPin || storedVal === undefined || storedVal === null) return { matches: false };
  const strVal = String(storedVal).trim();
  if (!strVal) return { matches: false };

  if (strVal.startsWith('$scrypt$') && verifyScryptHash(inputCleanPin, strVal)) {
    return { matches: true };
  }

  return { matches: false };
}

export function verifyPinMatch(inputCleanPin: string, storedPin: any): { matches: boolean } {
  return verifySingleFieldValue(inputCleanPin, storedPin);
}

export function verifyDocMatch(inputCleanPin: string, docData: any): { matches: boolean } {
  if (!docData) return { matches: false };
  const candidateFields = [docData.pin, docData.ownerPin, docData.adminPin, docData.pinLookupHash];
  for (const fieldVal of candidateFields) {
    const check = verifySingleFieldValue(inputCleanPin, fieldVal);
    if (check.matches) {
      return check;
    }
  }
  return { matches: false };
}
