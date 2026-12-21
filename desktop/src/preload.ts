import { contextBridge, ipcRenderer } from 'electron';

type BackendStatus = { state: 'stopped' | 'starting' | 'running' | 'restarting' | 'failed'; restarts: number; lastExit: string | null };

// The website never sets this, so desktop-only UI (the sync badge) stays hidden there.
// Only these few calls cross the bridge. No file, process or secret access is exposed.
contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true,
  platform: process.platform,
  backend: {
    status: (): Promise<BackendStatus> => ipcRenderer.invoke('desktop:backend-status'),
    restart: (): Promise<BackendStatus> => ipcRenderer.invoke('desktop:backend-restart'),
    /** Calls back on every change; returns a function that stops listening. */
    onStatus: (cb: (s: BackendStatus) => void): (() => void) => {
      const listener = (_e: unknown, s: BackendStatus) => cb(s);
      ipcRenderer.on('desktop:backend-status', listener);
      return () => ipcRenderer.removeListener('desktop:backend-status', listener);
    },
  },
});
