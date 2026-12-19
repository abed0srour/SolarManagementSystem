import { contextBridge } from 'electron';

// The website never sets this, so desktop-only UI (the sync badge) stays hidden there.
contextBridge.exposeInMainWorld('desktop', { isDesktop: true });
