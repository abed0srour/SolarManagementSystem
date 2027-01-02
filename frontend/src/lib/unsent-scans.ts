'use client';

import { useEffect } from 'react';

/*
 * Scans live only on screen until they are saved, so every way out of such a screen asks first.
 * One screen at a time holds scans, which is why this is module state and not a context.
 */

declare global {
  interface Window {
    /** Read by the desktop app before it quits. */
    __unsentScans?: boolean;
  }
}

/** The question to ask; null while nothing would be lost. */
let question: string | null = null;
/** Set when a page load was already agreed to, or must not be stopped. */
let skipUnload = false;
/** Address of the extra history entry that catches the Back button. */
let guardUrl: string | null = null;
let watchingBack = false;

/** True when it is fine to leave: nothing is unsaved, or the person chose to lose it. */
export function confirmLeave(): boolean {
  return question === null || window.confirm(question);
}

/** For a page load the app starts itself, after asking or where asking makes no sense. */
export function allowUnload(): void {
  skipUnload = true;
}

function pushGuard() {
  window.history.pushState(null, '');
  guardUrl = window.location.href;
}

// Back from the extra entry lands on the same screen, which is the chance to ask.
function onPopState() {
  if (guardUrl !== window.location.href) return;
  guardUrl = null;
  if (confirmLeave()) {
    allowUnload();
    window.history.back();
  } else pushGuard();
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (skipUnload) return;
  e.preventDefault();
  e.returnValue = '';
}

// Links anywhere on the page. Runs before the link's own handler, so it can stop it.
function onClick(e: MouseEvent) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as Element).closest?.('a[href]') as HTMLAnchorElement | null;
  if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
  // Another website is a full page load, which the unload warning covers.
  if (a.origin !== window.location.origin) return;
  if (a.pathname === window.location.pathname && a.search === window.location.search) return;
  if (!confirmLeave()) {
    e.preventDefault();
    e.stopPropagation();
  }
}

/** Warn before leaving while `active`. */
export function useUnsentScans(active: boolean, text: string): void {
  useEffect(() => {
    if (!active) return;
    question = text;
    skipUnload = false;
    window.__unsentScans = true;
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    // Stays installed, so a leftover extra entry is stepped over instead of swallowing a Back press.
    if (!watchingBack) {
      window.addEventListener('popstate', onPopState);
      watchingBack = true;
    }
    if (guardUrl !== window.location.href) pushGuard();
    return () => {
      question = null;
      window.__unsentScans = false;
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
      // The screen was left, so its extra entry is no longer the current one.
      if (guardUrl !== window.location.href) guardUrl = null;
    };
  }, [active, text]);
}
