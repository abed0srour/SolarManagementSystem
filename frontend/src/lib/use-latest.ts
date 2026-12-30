import { useCallback, useRef } from 'react';

/**
 * For searches, where an older reply can arrive after a newer one. Call the
 * returned function when a new query starts; it hands back a check that is true
 * only while no later query has started.
 */
export function useLatest() {
  const seq = useRef(0);
  return useCallback(() => {
    const id = ++seq.current;
    return () => id === seq.current;
  }, []);
}
