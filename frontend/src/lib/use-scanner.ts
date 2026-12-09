import { useEffect, useRef } from 'react';

/**
 * Listen for a USB/Bluetooth barcode scanner anywhere on the page.
 *
 * These scanners behave as a keyboard: they type the code and press Enter,
 * far faster than a person types. A field that has focus receives the code
 * itself; this hook catches the codes that land elsewhere (focus drifted after
 * a button press) by buffering fast keystrokes until Enter.
 */
export function useScanner(onScan: (code: string) => void, minLength = 3) {
  const handler = useRef(onScan);
  handler.current = onScan;

  useEffect(() => {
    let buffer = '';
    let last = 0;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const now = Date.now();
      if (now - last > 100) buffer = ''; // a person types slower than this
      last = now;
      if (e.key === 'Enter') {
        const code = buffer.trim();
        buffer = '';
        if (code.length >= minLength) {
          e.preventDefault();
          handler.current(code);
        }
      } else if (e.key.length === 1) {
        buffer += e.key;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [minLength]);
}
