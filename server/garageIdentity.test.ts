import { afterEach, describe, expect, it, vi } from 'vitest';

// Phase 1.3 of the owner connected-audit fix plan (2026-12-05): the Worker
// enforced PIN uniqueness but NOT garage name/phone uniqueness \u2014 the only
// guard was client-side against a partially-paginated list, so duplicates
// (Arabic name variants, phones on unloaded pages, a delegate's phone used
// for a garage) slipped through. server/garageIdentity.ts is the
// server-authoritative guard used by the create + update garage routes.

vi.mock('./firebaseAdmin', () => ({
  adminDb: {
    doc: vi.fn((path: string) => ({ path })),
    collection: vi.fn(),
    getAll: vi.fn(),
  },
}));

import { findGarageIdentityConflict, normalizeArabicNameKey } from './garageIdentity';
import { adminDb } from './firebaseAdmin';

afterEach(() => vi.clearAllMocks());

const adminDbMock = vi.mocked(adminDb, true);

type QueryMeta = { collection: string; field?: string; value?: string };

// Fake Firestore query chain carrying its identity so each test can decide
// which snapshot a given query resolves to.
function makeQuery(collection: string, field?: string, value?: string): any {
  const chain: any = {
    __meta: { collection, field, value } as QueryMeta,
    where: (f: string, _op: string, v: string) => makeQuery(collection, f, v),
    limit: () => chain,
    get: async () => { throw new Error('unexpected non-transactional get in test'); },
  };
  return chain;
}

function docsOf(docs: Array<{ id: string; name?: string }>) {
  return { docs: docs.map((d) => ({ id: d.id, data: () => ({ name: d.name || '' }) })) };
}

describe('normalizeArabicNameKey', () => {
  it('collapses Alef variants so \u0623\u062d\u0645\u062f and \u0627\u062d\u0645\u062f produce the same key', () => {
    expect(normalizeArabicNameKey('\u062c\u0631\u0627\u062c \u0623\u062d\u0645\u062f'))
      .toBe(normalizeArabicNameKey('\u062c\u0631\u0627\u062c \u0627\u062d\u0645\u062f'));
  });

  it('collapses Teh Marbuta with Heh and Alef Maksura with Yeh', () => {
    expect(normalizeArabicNameKey('\u0645\u0643\u062a\u0628\u0629 \u0627\u0644\u0646\u0648\u0631'))
      .toBe(normalizeArabicNameKey('\u0645\u0643\u062a\u0628\u0647 \u0627\u0644\u0646\u0648\u0631'));
    expect(normalizeArabicNameKey('\u0645\u0635\u0637\u0641\u0649 \u0627\u0644\u0639\u0644\u064a'))
      .toBe(normalizeArabicNameKey('\u0645\u0635\u0637\u0641\u064a \u0627\u0644\u0639\u0644\u064a'));
  });

  it('collapses internal whitespace and trims', () => {
    expect(normalizeArabicNameKey('  \u062c\u0631\u0627\u062c   \u0627\u0644\u0646\u0648\u0631  '))
      .toBe(normalizeArabicNameKey('\u062c\u0631\u0627\u062c \u0627\u0644\u0646\u0648\u0631'));
  });

  it('is case-insensitive for latin text and empty for non-strings', () => {
    expect(normalizeArabicNameKey('El-Nour GARAGE')).toBe('el-nour garage');
    expect(normalizeArabicNameKey(undefined)).toBe('');
    expect(normalizeArabicNameKey(null)).toBe('');
  });
});

describe('findGarageIdentityConflict', () => {
  it('detects a name conflict through the normalized nameKey query', async () => {
    adminDbMock.collection.mockImplementation(((name: string) =>
      makeQuery(name)) as any);
    const runQuery = async (q: any) => {
      const meta = q.__meta as QueryMeta;
      if (meta.collection === 'garages' && meta.field === 'nameKey') {
        return docsOf([{ id: 'g-old', name: '\u062c\u0631\u0627\u062c \u0642\u062f\u064a\u0645' }]);
      }
      return docsOf([]);
    };

    const conflict = await findGarageIdentityConflict(runQuery, { name: '\u062c\u0631\u0627\u062c \u0623\u062d\u0645\u062f' });
    expect(conflict).toMatchObject({ field: 'name', kind: 'garage', takenBy: '\u062c\u0631\u0627\u062c \u0642\u062f\u064a\u0645' });
  });

  it('also queries the exact raw name as a legacy fallback when it differs from the key', async () => {
    const queried: QueryMeta[] = [];
    adminDbMock.collection.mockImplementation(((name: string) =>
      makeQuery(name)) as any);
    const runQuery = async (q: any) => {
      queried.push(q.__meta as QueryMeta);
      return docsOf([]);
    };

    await findGarageIdentityConflict(runQuery, { name: '\u062c\u0631\u0627\u062c \u0623\u062d\u0645\u062f' });
    expect(queried.some((q) => q.collection === 'garages' && q.field === 'nameKey')).toBe(true);
    expect(queried.some((q) => q.collection === 'garages' && q.field === 'name')).toBe(true);
  });

  it('excludes the garage being updated from the conflict scan', async () => {
    adminDbMock.collection.mockImplementation(((name: string) =>
      makeQuery(name)) as any);
    const runQuery = async (q: any) => {
      const meta = q.__meta as QueryMeta;
      if (meta.collection === 'garages' && meta.field === 'nameKey') {
        return docsOf([{ id: 'g-self', name: '\u062c\u0631\u0627\u062c \u0623\u062d\u0645\u062f' }]);
      }
      return docsOf([]);
    };

    const conflict = await findGarageIdentityConflict(runQuery, {
      name: '\u062c\u0631\u0627\u062c \u0623\u062d\u0645\u062f',
      excludeGarageId: 'g-self',
    });
    expect(conflict).toBeNull();
  });

  it('detects a phone conflict against a DELEGATE account (login-identity collision)', async () => {
    adminDbMock.collection.mockImplementation(((name: string) =>
      makeQuery(name)) as any);
    const runQuery = async (q: any) => {
      const meta = q.__meta as QueryMeta;
      if (meta.collection === 'delegates' && meta.field === 'phone') {
        return docsOf([{ id: 'd-1', name: '\u0645\u0646\u062f\u0648\u0628' }]);
      }
      return docsOf([]);
    };

    const conflict = await findGarageIdentityConflict(runQuery, { phone: '+201000000001' });
    expect(conflict).toMatchObject({ field: 'phone', kind: 'delegate', takenBy: '\u0645\u0646\u062f\u0648\u0628' });
  });

  it('returns null when nothing conflicts', async () => {
    adminDbMock.collection.mockImplementation(((name: string) =>
      makeQuery(name)) as any);
    const runQuery = async () => docsOf([]);
    expect(await findGarageIdentityConflict(runQuery, { name: '\u062c\u0631\u0627\u062c \u062c\u062f\u064a\u062f', phone: '+201111111111' })).toBeNull();
  });

  it('returns null without querying when neither name nor phone is provided', async () => {
    adminDbMock.collection.mockImplementation(((name: string) =>
      makeQuery(name)) as any);
    const runQuery = vi.fn(async () => docsOf([]));
    expect(await findGarageIdentityConflict(runQuery, {})).toBeNull();
    expect(runQuery).not.toHaveBeenCalled();
  });
});
