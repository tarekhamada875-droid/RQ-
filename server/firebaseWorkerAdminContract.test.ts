import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { adminDb, FieldValue, initializeFirebaseAdmin } from './firebaseWorkerAdmin';

/**
 * CONTRACT TEST — the production REST client must implement everything the
 * routes use.
 *
 * Why this test exists (full-codebase audit, 2026-11-21): the production
 * build (tools/build-cloudflare.mjs) aliases './firebaseAdmin' →
 * './firebaseWorkerAdmin'. Dev and tests run against the real firebase-admin
 * SDK, so CI is green even when the hand-rolled REST client is missing a
 * method the routes call. Three production crashes shipped exactly this way:
 *
 *   1. adminDb.getAll(...)            → GET /api/admin/credit-requests 500'd
 *                                       (silently swallowed by the UI — the
 *                                       owner never saw delegate credit
 *                                       requests).
 *   2. FieldValue.delete()            → clearing a garage's per-garage
 *                                       credit price always failed.
 *   3. adminAuth.deleteUser(uid)      → account deletion used to leave a live
 *                                       Firebase Auth account behind (error
 *                                       swallowed).
 *
 * This test scans every server route file for the methods it uses and fails
 * unless firebaseWorkerAdmin implements them. If this test fails, implement
 * the missing method in server/firebaseWorkerAdmin.ts — do NOT weaken the
 * test.
 */

const SERVER_DIR = join(process.cwd(), 'server');
const EXCLUDED_FILES = new Set(['firebaseWorkerAdmin.ts', 'firebaseAdmin.ts']);

interface ScanResult {
  methods: string[];
  usage: string[];
}

function collectServerFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !EXCLUDED_FILES.has(entry.name)) files.push(full);
    }
  };
  walk(SERVER_DIR);
  return files;
}

function scan(pattern: RegExp): ScanResult {
  const found = new Map<string, string[]>();
  for (const file of collectServerFiles()) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(pattern)) {
      const method = match[1];
      const line = source.slice(0, match.index).split('\n').length;
      const list = found.get(method) || [];
      list.push(`${file.replace(SERVER_DIR, 'server')}:${line}`);
      found.set(method, list);
    }
  }
  return {
    methods: [...found.keys()].sort(),
    usage: [...found.entries()].flatMap(([method, sites]) => sites.map((site) => `${site} uses ${method}()`))
  };
}

describe('production REST client contract (firebaseAdmin → firebaseWorkerAdmin alias)', () => {
  initializeFirebaseAdmin();

  it('implements every adminDb method the routes call', () => {
    const { methods, usage } = scan(/\badminDb\.([a-zA-Z_$][\w$]*)\s*\(/g);
    expect(methods.length, 'sanity: the scan must find adminDb usage').toBeGreaterThan(0);
    const missing = methods.filter((method) => typeof (adminDb as any)[method] !== 'function');
    expect(
      missing,
      `firebaseWorkerAdmin is missing adminDb methods used by routes. The production build aliases ` +
        `firebaseAdmin → firebaseWorkerAdmin (tools/build-cloudflare.mjs), so a missing method is a ` +
        `guaranteed production TypeError. Implement in server/firebaseWorkerAdmin.ts. Usage:\n${usage.join('\n')}`
    ).toEqual([]);
  });

  it('keeps the routes free of adminAuth usage (Phase 1 PR 3, 2026-12-06)', () => {
    // Worker-issued session tokens replaced Firebase Auth everywhere, and
    // the Identity Toolkit surface (deleteUser/listUsers/verifyIdToken) was
    // deleted with its last caller (anonAuthCleanup). This scan now guards
    // the OPPOSITE direction: no non-test server file may call adminAuth
    // methods — a new call site would silently crash in production, where
    // adminAuth is a stub proxy with no backing client.
    const { methods, usage } = scan(/\badminAuth\w*\.([a-zA-Z_$][\w$]*)\s*\(/g);
    expect(
      methods,
      `Firebase Auth is deleted — routes must not call adminAuth methods. ` +
        `Use Worker-issued session tokens (server/sessionTokens.ts). Usage:\n${usage.join('\n')}`
    ).toEqual([]);
  });

  it('implements every FieldValue operation the routes call', () => {
    const { methods, usage } = scan(/\bFieldValue\.([a-zA-Z_$][\w$]*)\s*\(/g);
    expect(methods.length, 'sanity: the scan must find FieldValue usage').toBeGreaterThan(0);
    const missing = methods.filter((method) => typeof (FieldValue as Record<string, unknown>)[method] !== 'function');
    expect(
      missing,
      `FieldValue is missing operations used by routes. Implement in server/firebaseWorkerAdmin.ts ` +
        `(and handle the sentinel in FirestoreRest.write). Usage:\n${usage.join('\n')}`
    ).toEqual([]);
  });

  it('exports every symbol the routes import from firebaseAdmin', async () => {
    const files = collectServerFiles();
    const imported = new Set<string>();
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*'[^']*firebaseAdmin'/g)) {
        for (const name of match[1].split(',')) {
          const clean = name.trim().split(/\s+as\s+/).pop()?.trim();
          if (clean) imported.add(clean);
        }
      }
    }
    expect(imported.size, 'sanity: the scan must find firebaseAdmin imports').toBeGreaterThan(0);
    const workerAdmin = await import('./firebaseWorkerAdmin');
    const missing = [...imported].filter((name) => workerAdmin[name as keyof typeof workerAdmin] === undefined);
    expect(
      missing,
      `Routes import symbols from './firebaseAdmin' that firebaseWorkerAdmin does not export. ` +
        `The production build aliases one into the other, so a missing export breaks production only.`
    ).toEqual([]);
  });
});

describe('translator guard rails (G1, 2026-11-30)', () => {
  const translatorSource = readFileSync(join(process.cwd(), 'server', 'firebaseWorkerAdmin.ts'), 'utf8');

  it('keeps the KNOWN LIMITS block at the top of the translator', () => {
    // G1: the translator is a hand-written REST client implementing exactly
    // the surface the routes use. The KNOWN LIMITS block is the map of what
    // exists and what silently doesn't — it must never be removed or buried.
    const head = translatorSource.slice(0, 4000);
    expect(head, 'KNOWN LIMITS block missing or no longer at the top of firebaseWorkerAdmin.ts').toContain('KNOWN LIMITS');
  });

  it('fails when a route uses a Firestore query operator the translator does not map', () => {
    // firestoreFilterOperator maps ==, >, >=, <, <= and SILENTLY falls back to
    // EQUAL for anything else. A route calling .where(f, 'in', v) would query
    // "field equals [object Array]" in production and return wrong data with
    // zero errors — exactly the silent-bug class this file is known for.
    // Supported set mirrors the translator's map; extend BOTH together.
    const supported = new Set(['==', '>', '>=', '<', '<=']);
    const unsupported: string[] = [];
    for (const file of collectServerFiles()) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/\.where\(\s*['"`][^'"`]*['"`]\s*,\s*['"`]([^'"`]+)['"`]/g)) {
        const op = match[1];
        const line = source.slice(0, match.index).split('\n').length;
        if (!supported.has(op)) {
          unsupported.push(`${file.replace(SERVER_DIR, 'server')}:${line} uses unsupported operator '${op}'`);
        }
      }
    }
    expect(
      unsupported,
      `Routes use query operators firebaseWorkerAdmin does not map (they would silently become ` +
        `EQUAL in production). Either add the operator to firestoreFilterOperator + the KNOWN LIMITS ` +
        `block, or rewrite the query. Offenders:\n${unsupported.join('\n')}`
    ).toEqual([]);
  });
});
