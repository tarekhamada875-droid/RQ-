/**
 * IndexedDB notebook storage — the durable notebook on the garage phone
 * (local-first Phase 3). Same contract as the memory store; jsdom cannot
 * emulate IndexedDB, so the engine tests run against the memory store and
 * this driver is exercised by the E2E browser smoke once Phase 4 wires it.
 *
 * If the IndexedDB API is unavailable, the caller falls back to the memory
 * store — the accepted lost-notebook rule applies. Open and transaction
 * failures are surfaced instead of silently replacing durable data with an
 * empty memory notebook.
 */

import type {
  NotebookCarRecord,
  NotebookGarageProfile,
  NotebookStorage,
  NotebookSubscriber
} from './types';
import { NOTEBOOK_DB_NAME } from '../utils/storageKeys';

const DB_VERSION = 1;
const KV_STORE = 'kv';
const CAR_STORE = 'cars';
const SUBSCRIBER_STORE = 'subscribers';

const PROFILE_KEY = 'garageProfile';

function openNotebookDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(NOTEBOOK_DB_NAME, DB_VERSION);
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
    let request: IDBRequest<T> | null = null;
    let result!: T;
    let requestSucceeded = false;
    let settled = false;

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const transactionError = () => transaction.error ?? request?.error ?? new Error('NOTEBOOK_TX_FAILED');

    transaction.oncomplete = () => {
      if (settled) return;
      if (!requestSucceeded) {
        fail(new Error('NOTEBOOK_TX_FAILED'));
        return;
      }
      settled = true;
      resolve(result);
    };
    transaction.onerror = () => fail(transactionError());
    transaction.onabort = () => fail(transactionError());

    try {
      const pendingRequest = run(transaction.objectStore(storeName));
      request = pendingRequest;
      pendingRequest.onsuccess = () => {
        result = pendingRequest.result;
        requestSucceeded = true;
      };
      pendingRequest.onerror = () => fail(pendingRequest.error ?? new Error('NOTEBOOK_TX_FAILED'));
    } catch (error) {
      fail(error);
    }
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
    if (!dbPromise) {
      dbPromise = openNotebookDb().catch((error: unknown) => {
        dbPromise = null;
        throw error;
      });
    }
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
      await withStore(await getDb(), CAR_STORE, 'readwrite', (store) => store.put({ ...car, id: car.plateNumberRaw }) as IDBRequest<IDBValidKey>);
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
        let settled = false;
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        const transactionError = () => transaction.error ?? new Error('NOTEBOOK_SUBSCRIBERS_FAILED');
        transaction.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        transaction.onerror = () => fail(transactionError());
        transaction.onabort = () => fail(transactionError());
        try {
          const store = transaction.objectStore(SUBSCRIBER_STORE);
          const track = <T>(request: IDBRequest<T>): void => {
            request.onerror = () => fail(request.error ?? new Error('NOTEBOOK_SUBSCRIBERS_FAILED'));
          };
          track(store.clear());
          for (const subscriber of subscribers) track(store.put({ ...subscriber }));
        } catch (error) {
          fail(error);
        }
      });
    },
    async replaceNotebook(snapshot) {
      const db = await getDb();
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown) => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        let transaction: IDBTransaction;
        try {
          transaction = db.transaction([KV_STORE, CAR_STORE, SUBSCRIBER_STORE], 'readwrite');
        } catch (error) {
          fail(error);
          return;
        }
        transaction.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        transaction.onerror = () => fail(transaction.error ?? new Error('NOTEBOOK_RESTORE_FAILED'));
        transaction.onabort = () => fail(transaction.error ?? new Error('NOTEBOOK_RESTORE_FAILED'));
        try {
          const kv = transaction.objectStore(KV_STORE);
          if (snapshot.profile) {
            kv.put({ key: PROFILE_KEY, value: snapshot.profile });
          } else {
            kv.delete(PROFILE_KEY);
          }
          const cars = transaction.objectStore(CAR_STORE);
          cars.clear();
          for (const car of snapshot.cars) {
            cars.put({ ...car, id: car.plateNumberRaw });
          }
          const subscribers = transaction.objectStore(SUBSCRIBER_STORE);
          subscribers.clear();
          for (const subscriber of snapshot.subscribers) {
            subscribers.put({ ...subscriber });
          }
        } catch (error) {
          fail(error);
          try {
            transaction.abort();
          } catch {
          }
        }
      });
    },
    async putSubscriber(subscriber) {
      await withStore(await getDb(), SUBSCRIBER_STORE, 'readwrite', (store) => store.put({ ...subscriber }) as IDBRequest<IDBValidKey>);
    },
    async deleteSubscriberById(id) {
      await withStore(await getDb(), SUBSCRIBER_STORE, 'readwrite', (store) => store.delete(id) as IDBRequest<undefined>);
    }
  };
}

async function createMemoryNotebookStorage(): Promise<NotebookStorage> {
  const { createMemoryNotebookStorage: createMemory } = await import('./memoryStorage');
  return createMemory();
}

export async function createNotebookStorage(): Promise<NotebookStorage> {
  if (typeof indexedDB === 'undefined' || !indexedDB || typeof indexedDB.open !== 'function') {
    return createMemoryNotebookStorage();
  }
  const db = await openNotebookDb();
  return createIndexedDbNotebookStorage(db);
}
