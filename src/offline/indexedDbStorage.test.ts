import { describe, expect, it } from 'vitest';
import { createIndexedDbNotebookStorage } from './indexedDbStorage';
import type { NotebookCarRecord } from './types';

function fakeRequest(result: unknown): any {
  const request: any = { result };
  queueMicrotask(() => request.onsuccess?.());
  return request;
}

function fakeCarDb() {
  const rows = new Map<string, NotebookCarRecord>();
  const store = {
    get: (key: string) => fakeRequest(rows.get(key)),
    put: (value: NotebookCarRecord) => {
      rows.set(value.id, value);
      return fakeRequest(value.id);
    },
    delete: (key: string) => {
      rows.delete(key);
      return fakeRequest(undefined);
    },
    getAll: () => fakeRequest([...rows.values()])
  };
  const db = {
    transaction: () => ({ objectStore: () => store })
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
