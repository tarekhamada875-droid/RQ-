import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIndexedDbNotebookStorage, createNotebookStorage } from './indexedDbStorage';
import type { NotebookCarRecord } from './types';

function fakeRequest(result: unknown, transaction?: any): any {
  const request: any = { result };
  queueMicrotask(() => {
    request.onsuccess?.();
    transaction?.oncomplete?.();
  });
  return request;
}

function fakeCarDb() {
  const rows = new Map<string, NotebookCarRecord>();
  const db = {
    transaction: () => {
      const transaction: any = {};
      const store = {
        get: (key: string) => fakeRequest(rows.get(key), transaction),
        put: (value: NotebookCarRecord) => {
          rows.set(value.id, value);
          return fakeRequest(value.id, transaction);
        },
        delete: (key: string) => {
          rows.delete(key);
          return fakeRequest(undefined, transaction);
        },
        getAll: () => fakeRequest([...rows.values()], transaction)
      };
      transaction.objectStore = () => store;
      return transaction;
    }
  };
  return { db: db as unknown as IDBDatabase, rows };
}

const car: NotebookCarRecord = {
  id: 'abc123',
  plateNumber: 'أ ب ج 123',
  plateNumberRaw: 'abc123',
  type: 'hourly',
  status: 'inside',
  isSubscriber: false,
  entryTime: 1,
  exitTime: null,
  totalCost: null,
  enteredByUid: 'uid-1',
  enteredByEntityId: 'garage-1',
  enteredByRole: 'garage',
  enteredByName: 'Garage'
};

function controlledCarDb() {
  const request: any = { result: car.id, error: null };
  const transaction: any = { error: null };
  const store = { put: () => request };
  transaction.objectStore = () => store;
  const db = { transaction: () => transaction } as unknown as IDBDatabase;
  return { db, request, transaction };
}

function flushEvents(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('IndexedDB notebook car keys', () => {
  it('derives the stored key from the plate instead of trusting a mismatched id', async () => {
    const { db, rows } = fakeCarDb();
    const storage = createIndexedDbNotebookStorage(db);

    await storage.putCar({ ...car, id: 'legacy-id' });

    expect(rows.has('abc123')).toBe(true);
    expect(rows.has('legacy-id')).toBe(false);
    expect(await storage.getCar('abc123')).toMatchObject({ id: 'abc123' });

    await storage.deleteCar('abc123');
    expect(await storage.getCar('abc123')).toBeNull();
  });
});

describe('IndexedDB notebook initialization', () => {
  it('waits for the database open before returning durable storage', async () => {
    const request: any = {};
    const db = {} as IDBDatabase;
    const open = vi.fn(() => request);
    vi.stubGlobal('indexedDB', { open });
    let settled = false;

    const pending = createNotebookStorage().then((storage) => {
      settled = true;
      return storage;
    });

    expect(open).toHaveBeenCalledTimes(1);
    await flushEvents();
    expect(settled).toBe(false);

    request.result = db;
    request.onsuccess?.();
    await expect(pending).resolves.toBeDefined();
  });

  it('rejects a failed open and retries instead of caching the failure', async () => {
    const first: any = {};
    const second: any = {};
    const open = vi.fn()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);
    vi.stubGlobal('indexedDB', { open });

    const firstAttempt = createNotebookStorage();
    first.error = Object.assign(new Error('open failed'), { name: 'SecurityError' });
    first.onerror?.();
    await expect(firstAttempt).rejects.toThrow('open failed');

    const secondAttempt = createNotebookStorage();
    second.result = {} as IDBDatabase;
    second.onsuccess?.();
    await expect(secondAttempt).resolves.toBeDefined();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('uses memory storage only when the IndexedDB API is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);

    const storage = await createNotebookStorage();
    await storage.putCar(car);

    expect(await storage.getCar('abc123')).toMatchObject({ id: 'abc123' });
  });
});

describe('IndexedDB notebook transactions', () => {
  it('does not report a write as saved before the transaction completes', async () => {
    const { db, request, transaction } = controlledCarDb();
    const storage = createIndexedDbNotebookStorage(db);
    let settled = false;

    const writing = storage.putCar(car).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(request.onsuccess).toBeTypeOf('function'));
    request.onsuccess?.();
    await flushEvents();

    expect(settled).toBe(false);

    transaction.oncomplete?.();
    await writing;
    expect(settled).toBe(true);
  });

  it('rejects a write when its transaction aborts', async () => {
    const { db, request, transaction } = controlledCarDb();
    const storage = createIndexedDbNotebookStorage(db);

    const outcome = storage.putCar(car).then(
      () => ({ status: 'resolved' }),
      (error) => ({ status: 'rejected', error })
    );
    await vi.waitFor(() => expect(request.onsuccess).toBeTypeOf('function'));
    request.onsuccess?.();
    transaction.error = new Error('commit failed');
    transaction.onabort?.();

    await expect(outcome).resolves.toMatchObject({ status: 'rejected' });
  });

  it('replaces the whole notebook in one transaction', async () => {
    const operations: Array<{ store: string; operation: string; value?: unknown }> = [];
    const transaction: any = {};
    transaction.objectStore = (store: string) => ({
      put: (value: unknown) => {
        operations.push({ store, operation: 'put', value });
        return {};
      },
      delete: (key: string) => {
        operations.push({ store, operation: 'delete', value: key });
        return {};
      },
      clear: () => {
        operations.push({ store, operation: 'clear' });
        return {};
      },
    });
    const db = {
      transaction: (stores: string[], mode: string) => {
        expect(stores).toEqual(['kv', 'cars', 'subscribers']);
        expect(mode).toBe('readwrite');
        queueMicrotask(() => transaction.oncomplete?.());
        return transaction;
      },
    } as unknown as IDBDatabase;
    const storage = createIndexedDbNotebookStorage(db);
    const subscriber = {
      id: 'sub-1',
      plateNumber: 'أ ب ج 123',
      plateNumberRaw: 'abc123',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    };

    await storage.replaceNotebook({ profile: null, cars: [car], subscribers: [subscriber] });

    expect(operations).toEqual([
      { store: 'kv', operation: 'delete', value: 'garageProfile' },
      { store: 'cars', operation: 'clear' },
      { store: 'cars', operation: 'put', value: { ...car, id: 'abc123' } },
      { store: 'subscribers', operation: 'clear' },
      { store: 'subscribers', operation: 'put', value: subscriber },
    ]);
  });
});
