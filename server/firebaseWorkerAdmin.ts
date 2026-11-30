/**
 * KNOWN LIMITS — the hand-written Firestore REST translator (G1, 2026-11-30).
 *
 * This file is the app's ONLY database voice in production (the build aliases
 * firebaseAdmin → firebaseWorkerAdmin). It implements exactly the surface the
 * routes use and no more. Do not rewrite — extend deliberately, and extend
 * firebaseWorkerAdminContract.test.ts / firebaseWorkerAdminRestSurface.test.ts
 * with it. The contract tests fail when a route starts using something this
 * client does not implement (three production crashes shipped that way before
 * they existed — see the contract test header).
 *
 * Supported (anything not listed here is NOT implemented):
 *   - Docs: get / set / set({merge}) / update (existence-preconditioned) /
 *     delete, collection.add with a random UUID id, getAll (single :batchGet,
 *     caller order restored, missing docs as non-existing snapshots — NOT
 *     chunked past the API's own batchGet limits).
 *   - Field ops: FieldValue.increment (updateTransforms) and
 *     FieldValue.delete (updateMask without a written field) ONLY. No
 *     arrayUnion / arrayRemove / serverTimestamp.
 *   - Queries: where(==, >, >=, <, <=) — any other operator SILENTLY maps to
 *     EQUAL (the `|| 'EQUAL'` fallback in firestoreFilterOperator; guarded by
 *     the contract test). orderBy, limit, startAfter cursors (no startAt /
 *     endAt / endBefore), collectionGroup (allDescendants). No aggregate
 *     queries, no `in`/`not-in`/array-contains.
 *   - Transactions: runTransaction buffers writes client-side, commits once;
 *     ONLY a FirestoreWriteError 409 is retried (up to 5 attempts, exponential
 *     backoff capped at 1s) — business errors and non-409 write errors fail
 *     fast, and a thrown callback error never reruns the callback. Reads inside
 *     a transaction go through :batchGet with the transaction id.
 *   - Listeners: NONE. onSnapshot does not exist here — clients subscribe via
 *     their own Firebase JS SDK; the Worker only serves request/response.
 *   - Auth: deleteUser (Identity Toolkit accounts:delete), listUsers
 *     (accounts:batchGet pages, max 1000/page), verifyIdToken (RS256 against
 *     Google JWKs). One access-token cache serves both datastore and
 *     identitytoolkit scopes (see getGoogleAccessToken).
 */

type WorkerEnv = {
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_DATABASE_ID?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_SERVICE_ACCOUNT?: string;
};

type JsonMap = Record<string, unknown>;

type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
};

const DEFAULT_PROJECT = 'gen-lang-client-0091669619';
const DEFAULT_DATABASE = 'ai-studio-b470b79a-6ebe-4e99-9d28-d7bc08d72759';
const googleCertsUrl = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let config: { projectId: string; databaseId: string; serviceAccount?: ServiceAccount } = {
  projectId: DEFAULT_PROJECT,
  databaseId: DEFAULT_DATABASE
};
let activeDb: FirestoreRest | null = null;
let activeAuth: FirebaseAuthRest | null = null;
let accessTokenCache: { token: string; expiresAt: number } | null = null;
let certCache: { expiresAt: number; keys: Record<string, JsonMap> } | null = null;
// PERF (audit PR-1, 2026-11-08): imported RSA CryptoKeys are cached so
// `crypto.subtle.importKey` runs ONCE per cert rotation (≈1h), not once per
// authenticated request. RSA-2048 JWK import is 1-5ms CPU; on a hot isolate
// handling 50 req/s this previously cost 50-250ms/s of pure crypto overhead.
// Keyed by `kid` so cert rotations correctly invalidate the matching entry.
const certCryptoKeys: Map<string, CryptoKey> = new Map();
// PERF (audit PR-1, 2026-11-08): the service-account private-key CryptoKey
// is cached at module scope. The PEM is stable for the isolate's lifetime,
// so re-importing on every access-token refresh (~1h) was wasted work.
// Severity: medium (not critical — runs ~once per hour per isolate, not
// per request). Kept in this PR because it's a one-line addition next to
// the certCryptoKeys cache and the same architectural pattern.
let serviceAccountCryptoKey: CryptoKey | null = null;
// PERF (audit C1/PR-A, 2026-11-09): env-stamp state for the init guard in
// initializeFirebaseAdmin. `lastInitEnv === null` means "never initialized";
// once set, subsequent calls with identical env bindings short-circuit.
// `lastInitServiceAccountRaw` tracks the previous raw service-account string
// so the CryptoKey cache is invalidated only on a real key change.
let lastInitEnv: { projectId?: string; databaseId?: string; rawServiceAccount?: string } | null = null;
let lastInitServiceAccountRaw: string | undefined = undefined;

function base64Url(value: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function importPrivateKey(privateKey: string): Promise<CryptoKey> {
  const pem = privateKey.replace(/\\n/g, '\n').replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  return crypto.subtle.importKey('pkcs8', fromBase64Url(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

async function signedJwt(header: JsonMap, payload: JsonMap, key: CryptoKey): Promise<string> {
  const encodedHeader = base64Url(JSON.stringify(header));
  const encodedPayload = base64Url(JSON.stringify(payload));
  const input = `${encodedHeader}.${encodedPayload}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(input));
  return `${input}.${base64Url(signature)}`;
}

async function getGoogleAccessToken(): Promise<string> {
  if (accessTokenCache && accessTokenCache.expiresAt > Date.now() + 60_000) return accessTokenCache.token;
  if (!config.serviceAccount) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not configured');
  const now = Math.floor(Date.now() / 1000);
  // PERF (audit PR-1, 2026-11-08): cache the imported CryptoKey — RSA-2048
  // PKCS#8 import is expensive (~5-15ms CPU) and the PEM is stable for the
  // isolate's lifetime. Subsequent calls (every ~1h) skip the import.
  if (!serviceAccountCryptoKey) {
    serviceAccountCryptoKey = await importPrivateKey(config.serviceAccount.private_key);
  }
  const assertion = await signedJwt(
    { alg: 'RS256', typ: 'JWT' },
    // Audit fix (2026-11-21): the token scope must ALSO cover the Identity
    // Toolkit API — FirebaseAuthRest.deleteUser calls accounts:delete on
    // identitytoolkit.googleapis.com, which rejects datastore-scoped tokens.
    // One token with both scopes keeps the single cache valid for both APIs.
    { iss: config.serviceAccount.client_email, scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit', aud: config.serviceAccount.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 },
    serviceAccountCryptoKey
  );
  const response = await fetch(config.serviceAccount.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  if (!response.ok) throw new Error(`FIREBASE_ACCESS_TOKEN_FAILED:${response.status}`);
  const body = await response.json() as { access_token: string; expires_in?: number };
  accessTokenCache = { token: body.access_token, expiresAt: Date.now() + Math.max(60, body.expires_in || 3600) * 1000 };
  return body.access_token;
}

async function firestoreRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getGoogleAccessToken();
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  headers.set('content-type', 'application/json');
  return fetch(`https://firestore.googleapis.com/v1/${path}`, { ...init, headers });
}

function encodeValue(value: unknown): JsonMap {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === 'object' && value && '__op' in value) {
    const op = (value as { __op: string; value?: unknown }).__op;
    if (op === 'increment') return { doubleValue: Number((value as unknown as { value: unknown }).value || 0) };
  }
  if (typeof value === 'object') {
    const fields: JsonMap = {};
    for (const [key, child] of Object.entries(value as JsonMap)) fields[key] = encodeValue(child);
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function decodeValue(value: any): any {
  if (!value) return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('timestampValue' in value) return new Date(value.timestampValue);
  if ('stringValue' in value) return value.stringValue;
  if ('referenceValue' in value) return value.referenceValue;
  if ('bytesValue' in value) return value.bytesValue;
  if ('geoPointValue' in value) return value.geoPointValue;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in value) return Object.fromEntries(Object.entries(value.mapValue.fields || {}).map(([key, child]) => [key, decodeValue(child)]));
  return value;
}

function decodeDocument(raw: any): JsonMap {
  return Object.fromEntries(Object.entries(raw?.fields || {}).map(([key, value]) => [key, decodeValue(value)]));
}

function firestoreFilterOperator(operator: string): string {
  return ({
    '==': 'EQUAL',
    '>': 'GREATER_THAN',
    '>=': 'GREATER_THAN_OR_EQUAL',
    '<': 'LESS_THAN',
    '<=': 'LESS_THAN_OR_EQUAL'
  } as Record<string, string>)[operator] || 'EQUAL';
}

class DocumentSnapshot {
  constructor(public readonly raw: any) {}
  get exists(): boolean { return !!this.raw; }
  get id(): string { return String(this.raw?.name || '').split('/').pop() || ''; }
  data(): JsonMap | undefined { return this.raw ? decodeDocument(this.raw) : undefined; }
  get ref(): DocumentReference { return new DocumentReference(String(this.raw?.name || '')); }
}

class DocumentReference {
  readonly id: string;
  constructor(public readonly name: string) { this.id = name.split('/').pop() || ''; }
  async get(): Promise<DocumentSnapshot> { return new DocumentSnapshot(await activeDb!.getDocument(this.name)); }
  async set(data: JsonMap, options?: { merge?: boolean }): Promise<void> { await activeDb!.write([{ reference: this.name, data, method: options?.merge ? 'merge' : 'set' }]); }
  async update(data: JsonMap): Promise<void> { await activeDb!.write([{ reference: this.name, data, method: 'update' }]); }
  async delete(): Promise<void> { await activeDb!.write([{ reference: this.name, data: {}, method: 'delete' }]); }
}

class QueryReference {
  constructor(public readonly collectionPath: string, public readonly filters: Array<{ field: string; op: string; value: unknown }> = [], public readonly maxResults?: number, public readonly sorts: Array<{ field: string; direction: string }> = [], public readonly allDescendants = false, public readonly cursor?: unknown[]) {}
  where(field: string, op: string, value: unknown): QueryReference { return new QueryReference(this.collectionPath, [...this.filters, { field, op, value }], this.maxResults, this.sorts, this.allDescendants, this.cursor); }
  limit(value: number): QueryReference { return new QueryReference(this.collectionPath, this.filters, value, this.sorts, this.allDescendants, this.cursor); }
  orderBy(field: string, direction = 'asc'): QueryReference { return new QueryReference(this.collectionPath, this.filters, this.maxResults, [...this.sorts, { field, direction }], this.allDescendants, this.cursor); }
  startAfter(...values: unknown[]): QueryReference { return new QueryReference(this.collectionPath, this.filters, this.maxResults, this.sorts, this.allDescendants, values); }
  async get(): Promise<{ empty: boolean; size: number; docs: DocumentSnapshot[] }> { const docs = await activeDb!.query(this); return { empty: docs.length === 0, size: docs.length, docs: docs.map((raw) => new DocumentSnapshot(raw)) }; }
}

class CollectionReference extends QueryReference {
  doc(id?: string): DocumentReference { return new DocumentReference(`${activeDb!.documentsRoot}/${this.collectionPath}/${id || crypto.randomUUID()}`); }
  async add(data: JsonMap): Promise<DocumentReference> {
    const document = this.doc();
    await document.set(data);
    return document;
  }
}

class FirestoreBatch {
  protected writes: Array<{ reference: string; data: JsonMap; method: string }> = [];
  set(ref: DocumentReference, data: JsonMap, options?: { merge?: boolean }): this { this.writes.push({ reference: ref.name, data, method: options?.merge ? 'merge' : 'set' }); return this; }
  update(ref: DocumentReference, data: JsonMap): this { this.writes.push({ reference: ref.name, data, method: 'update' }); return this; }
  delete(ref: DocumentReference): this { this.writes.push({ reference: ref.name, data: {}, method: 'delete' }); return this; }
  async commit(): Promise<void> { await activeDb!.write(this.writes); }
}

class FirestoreTransaction extends FirestoreBatch {
  constructor(private readonly transactionId: string) { super(); }
  async get(ref: DocumentReference | QueryReference): Promise<DocumentSnapshot | { empty: boolean; size: number; docs: DocumentSnapshot[] }> {
    if (ref instanceof QueryReference) {
      const rawDocuments = await activeDb!.query(ref, this.transactionId);
      const docs = rawDocuments.map((raw) => new DocumentSnapshot(raw));
      return { empty: docs.length === 0, size: docs.length, docs };
    }
    return new DocumentSnapshot(await activeDb!.getDocument(ref.name, this.transactionId));
  }
  get id(): string { return this.transactionId; }
  get pendingWrites(): Array<{ reference: string; data: JsonMap; method: string }> { return this.writes; }
}

class FirestoreWriteError extends Error {
  constructor(public readonly status: number) {
    super(`FIRESTORE_WRITE_FAILED:${status}`);
    this.name = 'FirestoreWriteError';
  }
}

class FirestoreRest {
  readonly documentsRoot: string;
  constructor(public readonly projectId: string, public readonly databaseId: string) { this.documentsRoot = `projects/${projectId}/databases/${databaseId}/documents`; }
  doc(path: string): DocumentReference { return new DocumentReference(`${this.documentsRoot}/${path}`); }
  collection(path: string): CollectionReference { return new CollectionReference(path); }
  collectionGroup(path: string): QueryReference { return new QueryReference(path, [], undefined, [], true); }
  batch(): FirestoreBatch { return new FirestoreBatch(); }
  async runTransaction<T>(callback: (transaction: FirestoreTransaction) => Promise<T>): Promise<T> {
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const begin = await firestoreRequest(`${this.documentsRoot}:beginTransaction`, { method: 'POST', body: JSON.stringify({ options: { readWrite: {} } }) });
      if (!begin.ok) throw new Error(`FIRESTORE_TRANSACTION_BEGIN_FAILED:${begin.status}`);
      const { transaction } = await begin.json() as { transaction: string };
      const tx = new FirestoreTransaction(transaction);
      try {
        const result = await callback(tx);
        await this.write(tx.pendingWrites, transaction);
        return result;
      } catch (error) {
        await firestoreRequest(`${this.documentsRoot}:rollback`, { method: 'POST', body: JSON.stringify({ transaction }) }).catch(() => undefined);
        if (!(error instanceof FirestoreWriteError) || error.status !== 409 || attempt + 1 >= maxAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(100 * (2 ** attempt), 1000)));
      }
    }
    throw new Error('FIRESTORE_TRANSACTION_RETRY_EXHAUSTED');
  }
  /**
   * Audit fix (2026-11-21): batch document reads. The admin credit-request
   * list route calls adminDb.getAll(...) — with the real Admin SDK this
   * exists, but the production REST client never implemented it, so the
   * route threw TypeError (undefined is not a function) on EVERY page that
   * had at least one pending request, and the UI swallowed it silently.
   *
   * Uses the Firestore REST `:batchGet` endpoint. Results are reordered to
   * match the caller's reference order (the API may return them out of
   * order and interleaves `missing` rows); missing documents become
   * non-existing snapshots (exists: false, data(): undefined).
   */
  async getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> {
    if (refs.length === 0) return [];
    const names = refs.map((ref) => ref.name);
    const response = await firestoreRequest(`${this.documentsRoot}:batchGet`, {
      method: 'POST',
      body: JSON.stringify({ documents: names })
    });
    if (!response.ok) throw new Error(`FIRESTORE_GET_FAILED:${response.status}`);
    const rows = await response.json() as Array<{ found?: { name?: string }; missing?: string }>;
    const foundByName = new Map<string, any>();
    for (const row of rows) {
      if (row?.found?.name) foundByName.set(String(row.found.name), row.found);
    }
    return refs.map((ref) => new DocumentSnapshot(foundByName.get(ref.name) || null));
  }
  async getDocument(name: string, transaction?: string): Promise<any> {
    if (transaction) {
      const response = await firestoreRequest(`${this.documentsRoot}:batchGet`, { method: 'POST', body: JSON.stringify({ documents: [name], transaction }) });
      if (!response.ok) throw new Error(`FIRESTORE_GET_FAILED:${response.status}`);
      const rows = await response.json() as Array<{ found?: any }>;
      return rows[0]?.found || null;
    }
    const response = await firestoreRequest(name);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`FIRESTORE_GET_FAILED:${response.status}`);
    return response.json();
  }
  async query(query: QueryReference, transaction?: string): Promise<any[]> {
    const pathSegments = query.collectionPath.split('/').filter(Boolean);
    const collectionId = pathSegments.pop() || '';
    const parent = query.allDescendants || pathSegments.length === 0
      ? this.documentsRoot
      : `${this.documentsRoot}/${pathSegments.join('/')}`;
    const from: JsonMap = { collectionId, allDescendants: query.allDescendants };
    const structuredQuery: JsonMap = { from: [from] };
    if (query.filters.length === 1) {
      const filter = query.filters[0];
      structuredQuery.where = { fieldFilter: { field: { fieldPath: filter.field }, op: firestoreFilterOperator(filter.op), value: encodeValue(filter.value) } };
    } else if (query.filters.length > 1) {
      structuredQuery.where = { compositeFilter: { op: 'AND', filters: query.filters.map((filter) => ({ fieldFilter: { field: { fieldPath: filter.field }, op: firestoreFilterOperator(filter.op), value: encodeValue(filter.value) } })) } };
    }
    if (query.sorts.length) structuredQuery.orderBy = query.sorts.map((sort) => ({ field: { fieldPath: sort.field }, direction: sort.direction.toLowerCase() === 'desc' ? 'DESCENDING' : 'ASCENDING' }));
    if (query.maxResults) structuredQuery.limit = query.maxResults;
    if (query.cursor) structuredQuery.startAt = {
      values: query.cursor.map((value) => value instanceof DocumentReference ? { referenceValue: value.name } : encodeValue(value)),
      before: false
    };
    const response = await firestoreRequest(`${parent}:runQuery`, { method: 'POST', body: JSON.stringify({ parent, structuredQuery, ...(transaction ? { transaction } : {}) }) });
    if (!response.ok) throw new Error(`FIRESTORE_QUERY_FAILED:${response.status}`);
    const rows = await response.json() as Array<{ document?: any }>;
    return rows.filter((row) => row.document).map((row) => row.document);
  }
  async write(writes: Array<{ reference: string; data: JsonMap; method: string }>, transaction?: string): Promise<void> {
    const body = {
      writes: writes.map((write) => {
        if (write.method === 'delete') return { delete: write.reference };
        const fields: JsonMap = {};
        const transforms: JsonMap[] = [];
        // Audit fix (2026-11-21): FieldValue.delete() support. A delete-op
        // value means "remove this field from the document". In the Firestore
        // REST commit protocol that is expressed by listing the field path in
        // the updateMask while OMITTING it from the written fields. Before
        // this fix the route that clears a garage's per-garage credit price
        // crashed (FieldValue.delete was undefined) — see
        // creditGrantRoutes.ts /credit-rate clear:true.
        const deletedFieldPaths: string[] = [];
        for (const [key, value] of Object.entries(write.data)) {
          if (value && typeof value === 'object' && (value as { __op?: string }).__op === 'increment') {
            transforms.push({ fieldPath: key, increment: encodeValue((value as { value?: unknown }).value || 0) });
          } else if (value && typeof value === 'object' && (value as { __op?: string }).__op === 'delete') {
            deletedFieldPaths.push(key);
          } else {
            fields[key] = encodeValue(value);
          }
        }
        const update: JsonMap = { name: write.reference, fields };
        const result: JsonMap = { update };
        if (write.method === 'merge' || write.method === 'update') result.updateMask = { fieldPaths: [...Object.keys(fields), ...deletedFieldPaths] };
        if (write.method === 'update') result.currentDocument = { exists: true };
        if (transforms.length) result.updateTransforms = transforms;
        return result;
      }),
      ...(transaction ? { transaction } : {})
    };
    const response = await firestoreRequest(`${this.documentsRoot}:commit`, { method: 'POST', body: JSON.stringify(body) });
    if (!response.ok) throw new FirestoreWriteError(response.status);
  }
}

class FirebaseAuthRest {
  constructor(public readonly projectId: string) {}
  /**
   * Audit fix (2026-11-21): delete a Firebase Auth user via the Identity
   * Toolkit REST API. deleteUser remains available for any future route
   * that needs to clean up Firebase Auth accounts. Requires
   * the identitytoolkit scope on the service-account token (see
   * getGoogleAccessToken).
   */
  async deleteUser(uid: string): Promise<void> {
    const token = await getGoogleAccessToken();
    const response = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:delete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ localId: uid })
    });
    if (!response.ok) throw new Error(`FIREBASE_AUTH_DELETE_FAILED:${response.status}`);
  }

  /**
   * List Firebase Auth users in pages via the Identity Toolkit accounts:batchGet
   * REST endpoint (PR Day 2, 2026-11-23). Required for the nightly anonymous-
   * account cleanup cron — there is no Firestore collection backing Firebase
   * Auth users, so they cannot be queried via adminDb.
   *
   * Returns up to `maxResults` users (1000 max per the API) plus a nextPageToken
   * when more pages exist. Each `users[]` entry is the raw Identity Toolkit
   * account shape: { localId, email?, phoneNumber?, providerUserInfo[], ...,
   * lastLoginAt?, createdAt? }.
   *
   * Requires the identitytoolkit scope on the service-account token (see
   * getGoogleAccessToken). Best-effort: callers must catch and never surface
   * failures from a cron context.
   */
  async listUsers(maxResults: number = 1000, pageToken?: string): Promise<{ users: any[]; nextPageToken?: string }> {
    const token = await getGoogleAccessToken();
    const url = new URL(`https://identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:batchGet`);
    url.searchParams.set('maxResults', String(Math.min(1000, Math.max(1, maxResults))));
    if (pageToken) url.searchParams.set('nextPageToken', pageToken);
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` }
    });
    if (!response.ok) throw new Error(`FIREBASE_AUTH_LIST_FAILED:${response.status}`);
    const body = await response.json() as { users?: any[]; nextPageToken?: string };
    return { users: body.users || [], nextPageToken: body.nextPageToken };
  }
  async verifyIdToken(token: string): Promise<any> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('INVALID_TOKEN');
    const header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0]))) as { kid: string; alg: string };
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1]))) as any;
    if (header.alg !== 'RS256' || payload.iss !== `https://securetoken.google.com/${this.projectId}` || payload.aud !== this.projectId || !payload.sub || payload.exp * 1000 <= Date.now()) throw new Error('INVALID_TOKEN');
    const certs = await getGoogleCerts();
    const jwk = certs[header.kid];
    if (!jwk) throw new Error('INVALID_TOKEN_KEY');
    // PERF (audit PR-1, 2026-11-08): RSA JWK import is cached per `kid`.
    // On cert rotation (every ~1h via getGoogleCerts' TTL), the new `kid`s
    // miss the cache and get imported once; old `kid`s' entries persist
    // harmlessly until the cert cache TTL expires them via the prune below.
    let key = certCryptoKeys.get(header.kid);
    if (!key) {
      key = await crypto.subtle.importKey('jwk', jwk as JsonWebKey, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      certCryptoKeys.set(header.kid, key);
    }
    const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64Url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!valid) throw new Error('INVALID_TOKEN_SIGNATURE');
    return payload;
  }
}

async function getGoogleCerts(): Promise<Record<string, JsonMap>> {
  if (certCache && certCache.expiresAt > Date.now()) return certCache.keys;
  const response = await fetch(googleCertsUrl);
  if (!response.ok) throw new Error(`FIREBASE_CERTS_FAILED:${response.status}`);
  const jwks = await response.json() as { keys?: JsonMap[] };
  const keys = Object.fromEntries((jwks.keys || []).filter((key) => typeof key.kid === 'string').map((key) => [key.kid as string, key]));
  const maxAge = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] || 3600);
  certCache = { keys, expiresAt: Date.now() + maxAge * 1000 };
  // PERF (audit PR-1, 2026-11-08): prune cached CryptoKeys whose `kid` is no
  // longer in the active cert set. Without this, the certCryptoKeys Map would
  // grow unboundedly across rotations (Google rotates signing keys roughly
  // monthly). Only the kids still present in the new cert set stay cached;
  // stale entries (for rotated-out kids) get evicted so memory stays bounded.
  const activeKids = new Set(Object.keys(keys));
  for (const cachedKid of certCryptoKeys.keys()) {
    if (!activeKids.has(cachedKid)) certCryptoKeys.delete(cachedKid);
  }
  return keys;
}

/**
 * Sentinel field operations supported by the Worker REST client.
 * `increment` → atomic server-side increment (updateTransforms).
 * `delete`    → removes the field from the document (updateMask without a
 *               written field — see FirestoreRest.write).
 * The contract test (firebaseWorkerAdminContract.test.ts) fails if any
 * route starts using a FieldValue op this client does not implement.
 */
export const FieldValue = {
  increment: (value: number) => ({ __op: 'increment', value }),
  delete: () => ({ __op: 'delete' })
};

export function initializeFirebaseAdmin(env?: WorkerEnv): void {
  const raw = env?.FIREBASE_SERVICE_ACCOUNT_JSON || env?.FIREBASE_SERVICE_ACCOUNT;

  // PERF (audit C1/PR-A, 2026-11-09): env-stamp guard. cloudflareWorker.ts's
  // auth middleware calls this on EVERY request (`initializeFirebaseAdmin(c.env)`).
  // Without this guard, every request re-parsed the service-account JSON
  // (~2-3KB), rebuilt activeDb/activeAuth, and — the worst part — nulled
  // serviceAccountCryptoKey, defeating PR-1's CryptoKey cache entirely
  // (the "cache" was invalidated 50×/s on a hot isolate).
  //
  // The stamp compares the four WorkerEnv fields by string identity.
  // In Cloudflare Workers, `c.env` bindings are the same object across
  // requests on an isolate, so `===` hits the V8 reference-equality fast
  // path (O(1), no content scan). A genuinely changed binding (deploy
  // with new secrets, tests with a different service account) fails the
  // stamp and takes the slow path below.
  if (
    lastInitEnv &&
    lastInitEnv.projectId === env?.FIREBASE_PROJECT_ID &&
    lastInitEnv.databaseId === env?.FIREBASE_DATABASE_ID &&
    lastInitEnv.rawServiceAccount === raw
  ) {
    return; // env unchanged — keep activeDb/activeAuth and the CryptoKey cache
  }

  let serviceAccount: ServiceAccount | undefined;
  if (raw) {
    try { serviceAccount = JSON.parse(raw) as ServiceAccount; } catch { throw new Error('INVALID_FIREBASE_SERVICE_ACCOUNT_JSON'); }
  }
  config = { projectId: env?.FIREBASE_PROJECT_ID || serviceAccount?.project_id || DEFAULT_PROJECT, databaseId: env?.FIREBASE_DATABASE_ID || DEFAULT_DATABASE, serviceAccount };
  activeDb = new FirestoreRest(config.projectId, config.databaseId);
  activeAuth = new FirebaseAuthRest(config.projectId);
  lastInitEnv = { projectId: env?.FIREBASE_PROJECT_ID, databaseId: env?.FIREBASE_DATABASE_ID, rawServiceAccount: raw };
  // PERF (audit PR-1, 2026-11-08; narrowed by C1/PR-A, 2026-11-09): invalidate
  // the cached private-key CryptoKey ONLY when the service-account raw string
  // actually changed (test scenarios / operator key rotation). The C1 guard
  // above already prevents same-env calls from reaching this line, so the
  // per-request path NEVER nulls the key — PR-1's cache survives across
  // requests. A changed raw string with an identical private key would
  // re-import once on the next access-token refresh: harmless (one extra
  // ~5ms import per rotation) and strictly safer than reusing a key whose
  // provenance is no longer the active config.
  if (lastInitServiceAccountRaw !== undefined && raw !== lastInitServiceAccountRaw) {
    serviceAccountCryptoKey = null;
  }
  lastInitServiceAccountRaw = raw;
}

export const adminDb: any = new Proxy({}, { get(_target, property) {
  if (!activeDb) initializeFirebaseAdmin();
  if (!activeDb) throw new Error('ADMIN_SDK_NOT_INITIALIZED');
  const value = (activeDb as any)[property];
  return typeof value === 'function' ? value.bind(activeDb) : value;
} });
export const adminAuth: any = new Proxy({}, { get(_target, property) {
  if (!activeAuth) initializeFirebaseAdmin();
  if (!activeAuth) throw new Error('ADMIN_SDK_NOT_INITIALIZED');
  const value = (activeAuth as any)[property];
  return typeof value === 'function' ? value.bind(activeAuth) : value;
} });

/**
 * Returns true if the Firebase Admin SDK REST client is initialized and
 * ready to serve requests. Mirrors the same export in firebaseAdmin.ts.
 * Production builds alias firebaseAdmin → firebaseWorkerAdmin, so this
 * file must export the same surface.
 */
export function isFirebaseAdminInitialized(): boolean {
  if (!activeDb) initializeFirebaseAdmin();
  return Boolean(activeDb && activeAuth);
}

/** @internal Test seam for the C1 init-guard regression suite. Not production API. */
export function __c1TestServiceAccountKeyIsCached(): boolean {
  return serviceAccountCryptoKey !== null;
}

/** @internal Test seam — clears token/key caches so C1 tests start deterministic (prior tests in the file populate the 1h token cache). */
export function __c1TestResetAuthCaches(): void {
  accessTokenCache = null;
  serviceAccountCryptoKey = null;
}
