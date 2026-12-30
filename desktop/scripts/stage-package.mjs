#!/usr/bin/env node
/**
 * Collects everything the installer needs into desktop/stage/, laid out like the repo so the shell finds the same
 * paths whether it runs from source or installed:
 *
 *   stage/backend/dist, stage/backend/node_modules   compiled API + production dependencies + Prisma client
 *   stage/desktop/app/frontend                       built UI (run build-frontend.mjs first)
 *   stage/desktop/pgsql                              Postgres 17 binaries (run setup-pgsql.mjs first)
 *   stage/desktop/sql, stage/supabase/migrations     schema files the local migration runner applies
 *   stage/desktop-config.json                        PUBLIC defaults only (URLs and the Supabase anon key)
 *
 * Nothing here touches the running dev server: the backend is compiled straight into stage/, not backend/dist.
 * No .env file is ever copied, and the script fails if one ends up in the stage.
 *
 * Required environment (public values only), written to stage/desktop-config.json:
 *   SYNC_CLOUD_URL, SUPABASE_URL, SUPABASE_ANON_KEY
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, '..');
const repo = resolve(desktop, '..');
const stage = join(desktop, 'stage');

function fail(msg) {
  console.error(`\nstage-package: ${msg}\n`);
  process.exit(1);
}

function run(cmd, args, cwd, label) {
  console.log(`> ${label}`);
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' && cmd === 'npm' });
  if (r.status !== 0) fail(`${label} failed (exit ${r.status}).`);
}

function walk(dir, visit) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, visit);
    else visit(p, name);
  }
}

// Without these the installed app cannot check a sign-in or sync, and nothing shows until someone signs in.
const settings = ['SYNC_CLOUD_URL', 'SUPABASE_URL', 'SUPABASE_ANON_KEY'];
const unset = settings.filter((k) => !process.env[k]);
if (unset.length) fail(`Set ${unset.join(', ')} (public values) before packaging.`);

// 1. Inputs that must already exist (they are big or need a network, so this script does not hide them).
const uiServer = join(desktop, 'app', 'frontend', 'server.js');
if (!existsSync(uiServer)) fail('The built UI is missing. Run: node desktop/scripts/build-frontend.mjs');
const pgBin = join(desktop, 'pgsql', 'bin');
for (const exe of ['postgres.exe', 'initdb.exe', 'pg_ctl.exe', 'pg_dump.exe', 'pg_restore.exe']) {
  if (!existsSync(join(pgBin, exe))) fail(`Postgres is missing (${exe}). Run: node desktop/scripts/setup-pgsql.mjs --from "C:\\Program Files\\PostgreSQL\\17"`);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// 2. Backend: fresh Prisma client, compiled into the stage, production-only dependencies.
const backend = join(repo, 'backend');
const sb = join(stage, 'backend');
run('node', [join(backend, 'node_modules', 'prisma', 'build', 'index.js'), 'generate'], backend, 'prisma generate');
run(
  'node',
  [join(backend, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json', '--outDir', join(sb, 'dist'), '--incremental', 'false', '--sourceMap', 'false'],
  backend,
  'compile backend into stage/backend/dist',
);
if (!existsSync(join(sb, 'dist', 'src', 'main.js'))) fail('Backend compile did not produce dist/src/main.js.');
walk(join(sb, 'dist'), (p, name) => {
  if (/\.(spec|test)\.js$/.test(name)) rmSync(p);
});
cpSync(join(backend, 'package.json'), join(sb, 'package.json'));
cpSync(join(backend, 'package-lock.json'), join(sb, 'package-lock.json'));
run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], sb, 'install production dependencies');
// The generated client (with the Windows query engine) is built from the real schema, so copy it over the empty stub.
// (Interrupted generates leave query_engine*.tmpNNN files behind, ~20 MB each: skip them.)
cpSync(join(backend, 'node_modules', '.prisma', 'client'), join(sb, 'node_modules', '.prisma', 'client'), {
  recursive: true,
  filter: (src) => !/\.tmp\d*$/.test(src),
});
rmSync(join(sb, 'package-lock.json'));

// 3. UI, Postgres and schema files.
cpSync(join(desktop, 'app', 'frontend'), join(stage, 'desktop', 'app', 'frontend'), { recursive: true });
cpSync(join(desktop, 'pgsql'), join(stage, 'desktop', 'pgsql'), { recursive: true });
cpSync(join(desktop, 'sql'), join(stage, 'desktop', 'sql'), { recursive: true });
cpSync(join(repo, 'supabase', 'migrations'), join(stage, 'supabase', 'migrations'), { recursive: true });

// 4. Public defaults. Edited later in %APPDATA%\solar-store-desktop\desktop-config.json (that file wins).
// Installed copies check GitHub Releases for a newer version and ask before installing it.
const defaults = { AUTO_UPDATE: '1' };
for (const k of settings) defaults[k] = process.env[k];
writeFileSync(join(stage, 'desktop-config.json'), JSON.stringify(defaults, null, 2) + '\n');

// 5. Safety net: no secrets files in the installer.
const leaks = [];
walk(stage, (p, name) => {
  if (name === '.env' || (name.startsWith('.env.') && !name.endsWith('.example'))) leaks.push(p);
});
if (leaks.length) fail(`An environment file got into the stage, refusing to continue:\n  ${leaks.join('\n  ')}`);

console.log(`\nStaged at ${stage}\nNext: npm run dist:win   (inside desktop/)`);
