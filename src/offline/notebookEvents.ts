/**
 * Notebook change signal — a tiny pub/sub so UI that mirrors notebook state
 * (the balance card, the depleted wall) can refresh the moment a chip burns
 * or a box is cut/settled, without polling. The notebook storage itself stays
 * unreactive; the few mutation sites that touch money call notify().
 */

type Listener = () => void;

const listeners = new Set<Listener>();

export function notifyNotebookChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A broken listener must never break the money path.
    }
  }
}

export function subscribeNotebookChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
