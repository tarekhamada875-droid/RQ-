/**
 * Notebook singleton — one storage instance per app run, created lazily.
 * The engine is stateless; all state lives in the storage behind this.
 */

import type { NotebookStorage } from './types';

let instance: Promise<NotebookStorage> | null = null;

export function getNotebook(): Promise<NotebookStorage> {
  if (!instance) {
    const pending = import('./indexedDbStorage')
      .then(({ createNotebookStorage }) => createNotebookStorage());
    instance = pending;
    void pending.catch(() => {
      if (instance === pending) instance = null;
    });
  }
  return instance;
}

/** Test seam — swap the singleton (the engine stays untouched). */
export function setNotebookForTests(storage: NotebookStorage): void {
  instance = Promise.resolve(storage);
}
