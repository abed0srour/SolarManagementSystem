import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

export type DesktopConfig = {
  backendPort: number;
  pgPort: number;
  /** Where the window loads the UI from. */
  frontendUrl: string;
  /** Port of the bundled UI server the shell starts itself. Unused when DESKTOP_FRONTEND_URL points elsewhere (dev server). */
  frontendPort: number;
  /** True when the shell serves the built UI itself (no DESKTOP_FRONTEND_URL given). */
  serveFrontend: boolean;
  /** Cloud API the Sync button talks to. */
  syncCloudUrl: string;
  /** Supabase project URL and public (anon) key, for offline enrollment and re-checks. Both are public values. */
  supabaseUrl: string;
  supabaseAnonKey: string;
  /** Names of settings that are missing, so the app can say what is wrong instead of failing later. */
  missing: string[];
};

const FILE_KEYS = ['SYNC_CLOUD_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'DESKTOP_FRONTEND_URL'] as const;

function port(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

/**
 * Settings, lowest to highest priority: `desktop-config.json` in the app data folder (written by the installer
 * or by hand), then environment variables. Only public values belong here (URLs, the Supabase anon key).
 * Secrets are never read from this file: the vault key comes from Windows secure storage.
 */
export function loadConfig(userDataDir: string, env: NodeJS.ProcessEnv): DesktopConfig {
  let file: Record<string, unknown> = {};
  const path = join(userDataDir, 'desktop-config.json');
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      throw new Error(`desktop-config.json is not valid JSON (${path})`);
    }
  }
  const pick = (k: (typeof FILE_KEYS)[number]): string => {
    const fromEnv = env[k];
    if (fromEnv) return fromEnv;
    const fromFile = file[k];
    return typeof fromFile === 'string' ? fromFile : '';
  };
  const cfg: DesktopConfig = {
    backendPort: port(env.DESKTOP_BACKEND_PORT, 4010),
    pgPort: port(env.DESKTOP_PG_PORT, 54329),
    frontendUrl: '',
    frontendPort: port(env.DESKTOP_FRONTEND_PORT, 4011),
    serveFrontend: false,
    syncCloudUrl: pick('SYNC_CLOUD_URL'),
    supabaseUrl: pick('SUPABASE_URL'),
    supabaseAnonKey: pick('SUPABASE_ANON_KEY'),
    missing: [],
  };
  const explicitUrl = pick('DESKTOP_FRONTEND_URL');
  cfg.serveFrontend = !explicitUrl;
  cfg.frontendUrl = explicitUrl || `http://localhost:${cfg.frontendPort}` // Next redirects to 'localhost', so start there: one host, one cookie jar;
  if (!cfg.syncCloudUrl) cfg.missing.push('SYNC_CLOUD_URL');
  if (!cfg.supabaseUrl) cfg.missing.push('SUPABASE_URL');
  if (!cfg.supabaseAnonKey) cfg.missing.push('SUPABASE_ANON_KEY');
  return cfg;
}
