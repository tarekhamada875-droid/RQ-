/**
 * IndexedDB notebook storage — the durable notebook on the garage phone
 * (local-first Phase 3). Same contract as the memory store; jsdom cannot
 * emulate IndexedDB, so the engine tests run against the memory store and
 * this driver is exercised by the E2E browser smoke once Phase 4 wires it.
 *
 * If IndexedDB is unavailable (private-mode browsers), the caller falls
 * back to the memory store — the accepted lost-notebook rule applies.
 */

import type {
  ChipBoxState,
  NotebookCarRecord,
  NotebookGarageProfile,
  NotebookStorage,
  NotebookSubscriber
} from './types';

const DB_NAME = 'rq_notebook';
const DB_VERSION = 1;
const KV_STORE = 'kv';
const CAR_STORE = 'cars';
const SUBSCRIBER_STORE = 'subscribers';

const PROFILE_KEY = 'garageProfile';
const BOX_KEY = 'chipBox';

function openNotebookDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KV_STORE)) db.createObjectStore(KV_STORE, { keyPath: 'key' });
      if (!db.objectStoreNames.contains(CAR_STORE)) db.createObjectStore(CAR_STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(SUBSCRIBER_STORE)) db.createObjectStore(SUBSCRIBER_STORE, { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('NOTEBOOK_DB_OPEN_FAILED'));
  });
}

async function withStore<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = run(transaction.objectStore(storeName));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('NOTEBOOK_TX_FAILED'));
  });
}

async function kvGet<T>(db: IDBDatabase, key: string): Promise<T | null> {
  const row = await withStore<Record<string, unknown> | undefined>(db, KV_STORE, 'readonly', (store) => store.get(key) as IDBRequest<Record<string, unknown> | undefined>);
  return row ? (row.value as T) : null;
}

async function kvPut(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  await withStore(db, KV_STORE, 'readwrite', (store) => store.put({ key, value }) as IDBRequest<IDBValidKey>);
}

export function createIndexedDbNotebookStorage(db?: IDBDatabase): NotebookStorage {
  let dbPromise: Promise<IDBDatabase> | null = db ? Promise.resolve(db) : null;

  const getDb = (): Promise<IDBDatabase> => {
    if (!dbPromise) dbPromise = openNotebookDb();
    return dbPromise;
  };

  return {
    async getGarageProfile() {
      return kvGet<NotebookGarageProfile>(await getDb(), PROFILE_KEY);
    },
    async putGarageProfile(profile) {
      await kvPut(await getDb(), PROFILE_KEY, profile);
    },
    async getCar(plateRaw) {
      const car = await withStore<NotebookCarRecord | undefined>(await getDb(), CAR_STORE, 'readonly', (store) => store.get(plateRaw) as IDBRequest<NotebookCarRecord | undefined>);
      return car ?? null;
    },
    async putCar(car) {
      await withStore(await getDb(), CAR_STORE, 'readwrite', (store) => store.put({ ...car }) as IDBRequest<IDBValidKey>);
    },
    async deleteCar(plateRaw) {
      await withStore(await getDb(), CAR_STORE, 'readwrite', (store) => store.delete(plateRaw) as IDBRequest<undefined>);
    },
    async listCarsInside() {
      const all = await withStore<NotebookCarRecord[]>(await getDb(), CAR_STORE, 'readonly', (store) => store.getAll() as IDBRequest<NotebookCarRecord[]>);
      return all.filter((car) => car.status === 'inside');
    },
    async listCars() {
      const all = await withStore<NotebookCarRecord[]>(await getDb(), CAR_STORE, 'readonly', (store) => store.getAll() as IDBRequest<NotebookCarRecord[]>);
      return all.map((car) => ({ ...car }));
    },
    async listSubscribers() {
      return withStore<NotebookSubscriber[]>(await getDb(), SUBSCRIBER_STORE, 'readonly', (store) => store.getAll() as IDBRequest<NotebookSubscriber[]>);
    },
    async replaceSubscribers(subscribers) {
      const db = await getDb();
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(SUBSCRIBER_STORE, 'readwrite');
        const store = transaction.objectStore(SUBSCRIBER_STORE);
        store.clear();
        for (const subscriber of subscribers) store.put({ ...subscriber });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error ?? new Error('NOTEBOOK_SUBSCRIBERS_FAILED'));
      });
    },
    async getBox() {
      return kvGet<ChipBoxState>(await getDb(), BOX_KEY);
    },
    async putBox(box) {
      await kvPut(await getDb(), BOX_KEY, box);
    },
    async clearBox() {
      const db = await getDb();
      await withStore(db, KV_STORE, 'readwrite', (store) => store.delete(BOX_KEY) as IDBRequest<undefined>);
    }
  };
}

export async function createNotebookStorage(): Promise<NotebookStorage> {
  try {
    if (typeof indexedDB !== 'undefined' && indexedDB) {
      return createIndexedDbNotebookStorage();
    }
  } catch {
    // fall through to memory
  }
  const { createMemoryNotebookStorage } = await import('./memoryStorage');
  return createMemoryNotebookStorage();
}
