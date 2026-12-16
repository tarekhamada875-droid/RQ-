/**
 * Notebook storage health (offline, on-phone only):
 *  - persistent-storage request: asks Chrome to never evict the notebook
 *    automatically when the phone runs low on space (the realistic silent
 *    data-loss path; the user's explicit "clear site data" is a browser
 *    privacy law no site can escape).
 *  - wipe detector: the notebook lives in IndexedDB, which "clear site
 *    data" erases. A one-bit flag in localStorage survives that button
 *    (localStorage dies only with the same full wipe, in which case both
 *    sides are consistent and there is nothing to report). Flag set but no
 *    notebook profile = someone erased the storage.
 */

import { getNotebook } from './notebookInstance';

const NOTEBOOK_EVER_BOOTSTRAP_FLAG = 'rq_notebook_ever_bootstrapped';

export function hasNotebookEverBootstrapped(): boolean {
  try {
    return localStorage.getItem(NOTEBOOK_EVER_BOOTSTRAP_FLAG) === '1';
  } catch {
    return false;
  }
}

export function markNotebookBootstrapped(): void {
  try {
    localStorage.setItem(NOTEBOOK_EVER_BOOTSTRAP_FLAG, '1');
  } catch {
    // Storage unavailable — the wipe detector simply stays silent.
  }
}

/**
 * Ask Chrome to make origin storage persistent. Idempotent in browsers —
 * a granted answer is sticky. Resolves:
 *  - true  → granted (or already persistent): no automatic eviction
 *  - false → the browser refused (old device, low space): show the warning
 *  - null  → the API is unavailable: nothing to say either way
 */
export async function requestPersistentStorage(): Promise<boolean | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return null;
    return await navigator.storage.persist();
  } catch {
    return null;
  }
}

/**
 * True when the notebook should exist (it did before) but its profile is
 * gone — the signature of a storage wipe. Must be readable even while the
 * app is offline: no network involved.
 */
export async function detectNotebookWipe(): Promise<boolean> {
  if (!hasNotebookEverBootstrapped()) return false;
  try {
    const storage = await getNotebook();
    const profile = await storage.getGarageProfile();
    return !profile?.exists;
  } catch {
    return true;
  }
}
