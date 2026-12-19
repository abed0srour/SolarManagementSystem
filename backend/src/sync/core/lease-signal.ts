/**
 * "A numbering block is running low." NumberingService (inside a document transaction, no network allowed)
 * raises it; the sync service listens and schedules a cycle, which refills while the device is online.
 */
type Listener = () => void;
const listeners = new Set<Listener>();

export function onLeaseLow(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emitLeaseLow(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* a listener must never break numbering */
    }
  }
}
