import type { KeyboardEvent } from 'react';

/**
 * Makes a clickable row or card reachable with Tab and openable with Enter.
 * Enter pressed on a button or link inside it is left to that control.
 */
export function openOnEnter(open: () => void) {
  return {
    tabIndex: 0,
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
      e.preventDefault();
      open();
    },
  };
}
