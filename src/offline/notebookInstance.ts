/**
 * Notebook singleton — one storage instance per app run, created lazily.
 * The engine is stateless; all state lives in the storage behind this.
 */

import { createMemoryNotebookStorage } from './memoryStorage';
import type { NotebookStorage } from './types';

let instance: NotebookStorage | null = null;

export async function getNotebook(): Promise<NotebookStorage> {
  if (!instance) {
    try {
      if (typeof indexedDB !== 'undefined' && indexedDB) {
        const { createIndexedDbNotebookStorage } = await import('./indexedDbStorage');
        instance = createIndexedDbNotebookStorage();
        return instance;
      }
    } catch {
      // fall through to memory
    }
    instance = createMemoryNotebookStorage();
  }
  return instance;
}

/** Test seam — swap the singleton (the engine stays untouched). */
export function setNotebookForTests(storage: NotebookStorage): void {
  instance = storage;
}
