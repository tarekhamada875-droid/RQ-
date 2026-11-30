import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminDb, FieldValue, initializeFirebaseAdmin } from './firebaseWorkerAdmin';

/**
 * Behavior tests for the REST-client surface fixes (audit 2026-11-21):
 * adminDb.getAll, FieldValue.delete, adminAuth.deleteUser.
 *
 * These three were previously MISSING in production (the real Admin SDK
 * provides them, so dev/tests never noticed) and crashed real money flows:
 *   - getAll         → /api/admin/credit-requests always 500'd
 *   - FieldValue.delete → clearing a per-garage credit price always failed
 *   - deleteUser     → retired-role Firebase Auth accounts were previously never removed
 */

const FIRESTORE_ROOT = (project: string) => `projects/${project}/databases/(default)/documents`;

function initTestProject(project: string): void {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  initializeFirebaseAdmin({
    FIREBASE_PROJECT_ID: project,
    FIREBASE_DATABASE_ID: '(default)',
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      project_id: project,
      client_email: `${project}@example.invalid`,
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      token_uri: 'https://oauth2.googleapis.com/token'
    })
  });
}

describe('FirestoreRest.getAll (audit fix 2026-11-21)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('batch-reads documents and restores caller order, marking missing docs', async () => {
    const project = 'getall-test-project';
    const root = FIRESTORE_ROOT(project);
    const requests: Array<{ url: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':batchGet')) {
        // Deliberately out of order + interleaved missing row, as the real
        // API may return. Caller order must still be restored.
        return new Response(JSON.stringify([
          { found: { name: `${root}/garages/g2`, fields: { name: { stringValue: 'Garage Two' }, credits: { integerValue: '9' } } } },
          { missing: `${root}/garages/g3` },
          { found: { name: `${root}/garages/g1`, fields: { name: { stringValue: 'Garage One' }, credits: { integerValue: '5' } } } }
        ]), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject(project);

    const snaps = await adminDb.getAll(
      adminDb.doc('garages/g1'),
      adminDb.doc('garages/g2'),
      adminDb.doc('garages/g3')
    );

    expect(snaps).toHaveLength(3);
    expect(snaps[0].exists).toBe(true);
    expect(snaps[0].id).toBe('g1');
    expect(snaps[0].data()).toMatchObject({ name: 'Garage One', credits: 5 });
    expect(snaps[1].exists).toBe(true);
    expect(snaps[1].data()).toMatchObject({ name: 'Garage Two', credits: 9 });
    expect(snaps[2].exists).toBe(false);
    expect(snaps[2].data()).toBeUndefined();

    const batchGet = requests.find((request) => request.url.includes(':batchGet'));
    expect(JSON.parse(batchGet?.body || '{}').documents).toEqual([
      `${root}/garages/g1`,
      `${root}/garages/g2`,
      `${root}/garages/g3`
    ]);
  });

  it('returns an empty array for an empty call and throws a typed error on API failure', async () => {
    const project = 'getall-error-project';
    let failBatchGet = true;
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':batchGet')) {
        if (failBatchGet) return new Response('{"error":{"code":500}}', { status: 500 });
        return new Response('[]', { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject(project);

    expect(await adminDb.getAll()).toEqual([]);
    await expect(adminDb.getAll(adminDb.doc('garages/g1'))).rejects.toThrow('FIRESTORE_GET_FAILED:500');

    failBatchGet = false;
    const snaps = await adminDb.getAll(adminDb.doc('garages/g1'));
    expect(snaps).toHaveLength(1);
    expect(snaps[0].exists).toBe(false); // empty batchGet result → missing doc
  });
});

describe('FieldValue.delete (audit fix 2026-11-21)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('expresses a deleted field as updateMask entry without a written field', async () => {
    const commits: Array<{ writes: any[] }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':commit')) {
        commits.push(JSON.parse(String(init?.body || '{}')));
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('deleteop-test-project');

    // The exact production call shape: clearing a garage's per-garage price.
    await adminDb.doc('garages/g1').update({
      creditRateOverride: FieldValue.delete(),
      updatedAt: new Date('2026-11-21T00:00:00.000Z')
    });

    expect(commits).toHaveLength(1);
    const write = commits[0].writes[0];
    expect(write.currentDocument).toEqual({ exists: true });
    // The deleted field must NOT appear in the written fields…
    expect(write.update.fields).not.toHaveProperty('creditRateOverride');
    // …and MUST appear in the mask (absent-from-fields + in-mask = delete).
    expect(write.updateMask.fieldPaths).toContain('creditRateOverride');
    expect(write.updateMask.fieldPaths).toContain('updatedAt');
    expect(write.update.fields.updatedAt).toEqual({ timestampValue: '2026-11-21T00:00:00.000Z' });
  });
});

describe('FirebaseAuthRest.deleteUser (audit fix 2026-11-21)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls the Identity Toolkit accounts:delete endpoint with the uid', async () => {
    const requests: Array<{ url: string; body?: string; auth?: string }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: init?.headers && (init.headers as Record<string, string>).authorization
      });
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('identitytoolkit.googleapis.com')) {
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('authdelete-test-project');

    const { adminAuth } = await import('./firebaseWorkerAdmin');
    await (adminAuth as any).deleteUser('uid-to-delete-123');

    const call = requests.find((request) => request.url.includes('identitytoolkit.googleapis.com'));
    expect(call).toBeDefined();
    expect(call?.url).toContain('/projects/authdelete-test-project/accounts:delete');
    expect(JSON.parse(call?.body || '{}')).toEqual({ localId: 'uid-to-delete-123' });
    expect(call?.auth).toBe('Bearer test-access-token');
  });

  it('throws a typed error when the API rejects the delete', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('identitytoolkit.googleapis.com')) {
        return new Response('{"error":{"code":404}}', { status: 404 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('authdelete-fail-project');

    const { adminAuth } = await import('./firebaseWorkerAdmin');
    await expect((adminAuth as any).deleteUser('uid-missing')).rejects.toThrow('FIREBASE_AUTH_DELETE_FAILED:404');
  });
});

describe('transaction surface contract', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('exposes get/set/update/delete on the transaction object', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':beginTransaction')) return new Response(JSON.stringify({ transaction: 't1' }), { status: 200 });
      if (url.includes(':commit')) return new Response('{}', { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('txsurface-test-project');

    await adminDb.runTransaction(async (transaction: any) => {
      for (const method of ['get', 'set', 'update', 'delete']) {
        expect(typeof transaction[method], `transaction.${method} must exist`).toBe('function');
      }
      return 'ok';
    });
  });
});

describe('transaction retry semantics (G1)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function initTxProject(project: string, commitBehavior: (commitCount: number) => Response): { commitCountRef: { value: number }; rollbackCountRef: { value: number }; beginCountRef: { value: number } } {
    const counts = { commitCountRef: { value: 0 }, rollbackCountRef: { value: 0 }, beginCountRef: { value: 0 } };
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':beginTransaction')) {
        counts.beginCountRef.value += 1;
        return new Response(JSON.stringify({ transaction: `t-${counts.beginCountRef.value}` }), { status: 200 });
      }
      if (url.includes(':commit')) {
        counts.commitCountRef.value += 1;
        return commitBehavior(counts.commitCountRef.value);
      }
      if (url.includes(':rollback')) {
        counts.rollbackCountRef.value += 1;
        return new Response('{}', { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject(project);
    return counts;
  }

  it('exhausts exactly 5 attempts on persistent 409 conflicts, rolling back every attempt', async () => {
    // Persistent conflict — the pessimistic worst case for a hot garage doc.
    const counts = initTxProject('g1-retry-exhaust', () =>
      new Response(JSON.stringify({ error: { code: 409, status: 'ABORTED' } }), { status: 409 }));

    const callback = vi.fn(async (transaction: any) => {
      transaction.set(adminDb.doc('test_records/conflicted'), { value: 'x' });
      return 'never';
    });

    await expect(adminDb.runTransaction(callback)).rejects.toThrow('FIRESTORE_WRITE_FAILED:409');
    expect(callback).toHaveBeenCalledTimes(5);
    expect(counts.beginCountRef.value).toBe(5);
    expect(counts.commitCountRef.value).toBe(5);
    expect(counts.rollbackCountRef.value).toBe(5);
  });

  it('fails fast on a non-409 write error — one attempt, no retry', async () => {
    const counts = initTxProject('g1-retry-500', () =>
      new Response(JSON.stringify({ error: { code: 500, status: 'INTERNAL' } }), { status: 500 }));

    const callback = vi.fn(async (transaction: any) => {
      transaction.set(adminDb.doc('test_records/broken'), { value: 'x' });
      return 'never';
    });

    await expect(adminDb.runTransaction(callback)).rejects.toThrow('FIRESTORE_WRITE_FAILED:500');
    expect(callback).toHaveBeenCalledTimes(1);
    expect(counts.beginCountRef.value).toBe(1);
    expect(counts.commitCountRef.value).toBe(1);
    expect(counts.rollbackCountRef.value).toBe(1);
  });

  it('never reruns the callback when the callback itself throws a business error', async () => {
    // A business error means the callback already decided to abort (e.g.
    // GARAGE_NOT_FOUND). Rerunning it would re-execute its reads against a
    // possibly changed world for no benefit — and any retry of a MONEY
    // callback must be provably bounded to the 409 commit-conflict case.
    const counts = initTxProject('g1-retry-business', () => new Response('{}', { status: 200 }));

    const callback = vi.fn(async () => {
      throw new Error('GARAGE_NOT_FOUND');
    });

    await expect(adminDb.runTransaction(callback)).rejects.toThrow('GARAGE_NOT_FOUND');
    expect(callback).toHaveBeenCalledTimes(1);
    expect(counts.rollbackCountRef.value).toBe(1);
    expect(counts.commitCountRef.value).toBe(0);
  });

  it('reads documents inside a transaction through batchGet carrying the transaction id', async () => {
    const requests: Array<{ url: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':beginTransaction')) return new Response(JSON.stringify({ transaction: 'tx-read-1' }), { status: 200 });
      if (url.includes(':batchGet')) {
        return new Response(JSON.stringify([
          { found: { name: 'projects/g1-txread-project/databases/(default)/documents/garages/g1', fields: { credits: { integerValue: '77' } } } }
        ]), { status: 200 });
      }
      if (url.includes(':commit')) return new Response('{}', { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('g1-txread-project');

    const result = await adminDb.runTransaction(async (transaction: any) => {
      const snap = await transaction.get(adminDb.doc('garages/g1'));
      return snap.data();
    });

    expect(result).toMatchObject({ credits: 77 });
    const batchGet = requests.find((request) => request.url.includes(':batchGet'));
    const body = JSON.parse(batchGet?.body || '{}');
    expect(body.transaction).toBe('tx-read-1');
    expect(body.documents).toEqual(['projects/g1-txread-project/databases/(default)/documents/garages/g1']);
    // The write carries the same transaction id — one atomic unit.
    const commit = requests.find((request) => request.url.includes(':commit'));
    expect(JSON.parse(commit?.body || '{}').transaction).toBe('tx-read-1');
  });
});

describe('runQuery filter/order/limit combinations (G1)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('maps multiple where clauses into a compositeFilter with exact operators, orders, and limit', async () => {
    const requests: Array<{ url: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':runQuery')) return new Response(JSON.stringify([]), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('g1-query-project');

    // The money-path query shape (credit-ledger history): equality +
    // equality + range, ordered and bounded.
    await adminDb.collection('credit_ledger')
      .where('garageId', '==', 'g1')
      .where('kind', '==', 'paid_grant')
      .where('occurredAt', '>=', new Date('2026-11-30T00:00:00.000Z'))
      .orderBy('occurredAt', 'desc')
      .limit(50)
      .get();

    const structuredQuery = JSON.parse(requests.find((request) => request.url.includes(':runQuery'))?.body || '{}').structuredQuery;
    expect(structuredQuery.where.compositeFilter.op).toBe('AND');
    const ops = structuredQuery.where.compositeFilter.filters.map((f: any) => f.fieldFilter.op);
    expect(ops).toEqual(['EQUAL', 'EQUAL', 'GREATER_THAN_OR_EQUAL']);
    expect(structuredQuery.where.compositeFilter.filters[2].fieldFilter.value).toEqual({ timestampValue: '2026-11-30T00:00:00.000Z' });
    expect(structuredQuery.orderBy).toEqual([{ field: { fieldPath: 'occurredAt' }, direction: 'DESCENDING' }]);
    expect(structuredQuery.limit).toBe(50);
  });

  it('drops runQuery bookkeeping rows and reports empty correctly', async () => {
    const root = FIRESTORE_ROOT('g1-skiprows-project');
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':runQuery')) {
        // The REST API interleaves document-less rows as skipped-page markers.
        return new Response(JSON.stringify([
          { document: { name: `${root}/things/a`, fields: { n: { integerValue: '1' } } } },
          { skippedResults: 1 },
          {},
          { document: { name: `${root}/things/b`, fields: { n: { integerValue: '2' } } } }
        ]), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('g1-skiprows-project');

    const snapshot = await adminDb.collection('things').get();
    expect(snapshot.size).toBe(2);
    expect(snapshot.empty).toBe(false);
    expect(snapshot.docs.map((doc: any) => doc.data().n)).toEqual([1, 2]);
  });
});

describe('value encode/decode round-trips (G1)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('round-trips every value shape the routes store', async () => {
    const commits: Array<{ writes: any[] }> = [];
    let returnedDoc: any = null;
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes(':commit')) {
        commits.push(JSON.parse(String(init?.body || '{}')));
        return new Response('{}', { status: 200 });
      }
      if (url.endsWith('/documents/roundtrip/doc')) {
        // Echo back what was written, as the real API would store it.
        return new Response(JSON.stringify(returnedDoc), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    initTestProject('g1-roundtrip-project');

    const original = {
      nothing: null,
      flag: true,
      count: 42,
      ratio: 1.5,
      label: 'نص عربي',
      at: new Date('2026-11-30T12:34:56.000Z'),
      tags: ['a', 2, false, null],
      nested: { deep: { value: 7 }, list: [1, 'x'] }
    };
    await adminDb.doc('roundtrip/doc').set(original);

    // Encoded wire shape (what was sent to Firestore).
    const fields = commits[0].writes[0].update.fields;
    expect(fields.nothing).toEqual({ nullValue: null });
    expect(fields.flag).toEqual({ booleanValue: true });
    expect(fields.count).toEqual({ integerValue: '42' });
    expect(fields.ratio).toEqual({ doubleValue: 1.5 });
    expect(fields.label).toEqual({ stringValue: 'نص عربي' });
    expect(fields.at).toEqual({ timestampValue: '2026-11-30T12:34:56.000Z' });
    expect(fields.tags).toEqual({ arrayValue: { values: [{ stringValue: 'a' }, { integerValue: '2' }, { booleanValue: false }, { nullValue: null }] } });
    expect(fields.nested.mapValue.fields.deep.mapValue.fields.value).toEqual({ integerValue: '7' });
    expect(fields.nested.mapValue.fields.list.arrayValue.values).toEqual([{ integerValue: '1' }, { stringValue: 'x' }]);

    // Decode: the API returns the stored wire shape; data() must rebuild JS.
    returnedDoc = { name: FIRESTORE_ROOT('g1-roundtrip-project') + '/roundtrip/doc', fields };
    const snap = await adminDb.doc('roundtrip/doc').get();
    const decoded = snap.data() as any;
    expect(decoded.nothing).toBeNull();
    expect(decoded.flag).toBe(true);
    expect(decoded.count).toBe(42);
    expect(decoded.ratio).toBe(1.5);
    expect(decoded.label).toBe('نص عربي');
    expect(decoded.at).toEqual(new Date('2026-11-30T12:34:56.000Z'));
    expect(decoded.at).toBeInstanceOf(Date);
    expect(decoded.tags).toEqual(['a', 2, false, null]);
    expect(decoded.nested).toEqual({ deep: { value: 7 }, list: [1, 'x'] });
  });
});
