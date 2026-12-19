#!/usr/bin/env node
/**
 * Builds the UI the desktop app serves: the Next.js frontend as a self-contained server
 * (`node server.js`, no node_modules), with the desktop switches baked in at build time:
 *
 *   NEXT_PUBLIC_DESKTOP=1   turns on the sync badge, offline sign-in and the window.desktop bridge
 *   API_URL                 where "/api/*" is forwarded to: the local backend (default http://127.0.0.1:4010)
 *   NEXT_PUBLIC_SUPABASE_*  the public Supabase URL and anon key (taken from SUPABASE_URL / SUPABASE_ANON_KEY if unset)
 *
 * They are fixed into the build, so changing the backend port means building again. The build goes to its
 * own folder (.next-desktop), so it never touches a running `next dev`. Output: desktop/app/frontend/.
 *
 *   node desktop/scripts/build-frontend.mjs
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const frontend = join(root, 'frontend');
const distDir = '.next-desktop';
const out = join(root, 'desktop', 'app', 'frontend');

const env = {
  ...process.env,
  NEXT_PUBLIC_DESKTOP: '1',
  DESKTOP_BUILD: '1',
  NEXT_DIST_DIR: distDir,
  API_URL: process.env.API_URL || `http://127.0.0.1:${process.env.DESKTOP_BACKEND_PORT || 4010}`,
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '',
};
if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
  console.error('Set SUPABASE_URL and SUPABASE_ANON_KEY (public values) before building: they are fixed into the UI.');
  process.exit(1);
}

rmSync(join(frontend, distDir), { recursive: true, force: true });
const build = spawnSync(process.execPath, [join(frontend, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'], {
  cwd: frontend,
  env,
  stdio: 'inherit',
});
if (build.status !== 0) process.exit(build.status ?? 1);

const standalone = join(frontend, distDir, 'standalone');
if (!existsSync(join(standalone, 'server.js'))) {
  console.error('The build did not produce standalone/server.js (is output "standalone" set?).');
  process.exit(1);
}

// A standalone build does not copy static files or public/: add them next to the server.
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(standalone, out, { recursive: true });
cpSync(join(frontend, distDir, 'static'), join(out, distDir, 'static'), { recursive: true });
if (existsSync(join(frontend, 'public'))) cpSync(join(frontend, 'public'), join(out, 'public'), { recursive: true });
console.log(`Frontend ready: ${out}\nStart it with: node ${join(out, 'server.js')} (PORT, HOSTNAME=127.0.0.1)`);
