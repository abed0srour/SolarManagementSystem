#!/usr/bin/env node
/**
 * Read-only recorder for the 4-hour offline soak test. It never writes to the app's database and never touches
 * the app: it only reads, so it cannot change what it is measuring.
 *
 *   node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test                 sample every 5 min until Ctrl+C
 *   node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test --once          one sample, print it, exit
 *   node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test --mark "wifi off"   write a phase marker
 *   node desktop/scripts/soak-monitor.mjs --user-data-dir C:\solar-test --report        summary + pass/fail checks
 *
 * Options: --interval <seconds> (default 300), --pg-port (read from the running database), --backend-port (4010), --frontend-port (4011).
 * Samples go to <user-data-dir>\soak-samples.jsonl (one JSON object per line).
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { Client } = require(join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'node_modules', 'pg'));

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const dir = opt('user-data-dir');
if (!dir) {
  console.error('Usage: node desktop/scripts/soak-monitor.mjs --user-data-dir <folder> [--once | --mark "text" | --report] [--interval 300]');
  process.exit(2);
}
const runningPort = () => {
  try {
    return readFileSync(join(dir, 'pgdata', 'postmaster.pid'), 'utf8').split('\n')[3].trim();
  } catch {
    return '15432';
  }
};
const pgPort = Number(opt('pg-port', runningPort()));
const backendPort = Number(opt('backend-port', '4010'));
const frontendPort = Number(opt('frontend-port', '4011'));
const intervalMs = Math.max(10, Number(opt('interval', '300'))) * 1000;
const file = join(dir, 'soak-samples.jsonl');

const up = async (url) => {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    return r.status;
  } catch {
    return 0;
  }
};

const logStats = () => {
  const p = join(dir, 'backend.log');
  if (!existsSync(p)) return { starts: 0, errors: 0 };
  const text = readFileSync(p, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
  return {
    starts: (text.match(/Nest application successfully started/g) ?? []).length,
    errors: text.split('\n').filter((l) => /\bERROR\b/.test(l) && !/SUPABASE_URL \/ SUPABASE_SERVICE_ROLE_KEY are not set/.test(l)).length,
  };
};

async function sample() {
  const s = { t: new Date().toISOString(), backend: await up(`http://127.0.0.1:${backendPort}/api/sync/pending`), ui: await up(`http://127.0.0.1:${frontendPort}/login`), ...logStats(), db: false };
  const secret = join(dir, 'pgdata.secret');
  if (!existsSync(secret)) return s;
  const c = new Client({ host: '127.0.0.1', port: pgPort, user: 'postgres', password: readFileSync(secret, 'utf8').trim(), database: 'solar_store', connectionTimeoutMillis: 3000 });
  try {
    await c.connect();
    await c.query('SET default_transaction_read_only = on');
    s.db = true;
    const q = async (sql) => (await c.query(sql)).rows;
    s.changes = Object.fromEntries((await q(`SELECT "status", count(*)::int n FROM "SyncChange" GROUP BY 1`)).map((r) => [r.status, r.n]));
    s.maxSeq = Number((await q(`SELECT coalesce(max("seq"),0) m FROM "SyncChange"`))[0].m);
    s.conflictsOpen = (await q(`SELECT count(*)::int n FROM "SyncConflict" WHERE "status" = 'OPEN'`))[0].n;
    s.leases = await q(`SELECT "entity","prefix","rangeStart","rangeEnd","nextValue", ("rangeEnd"-"nextValue"+1) AS remaining FROM "NumberLease" ORDER BY "entity","rangeStart"`);
    s.state = Object.fromEntries((await q(`SELECT "key","value" FROM "SyncState" WHERE "key" NOT LIKE '%token%' AND "key" NOT LIKE '%secret%' AND "key" NOT LIKE '%password%'`)).map((r) => [r.key, String(r.value).slice(0, 60)]));
    s.devices = (await q(`SELECT count(*)::int n FROM "SyncState"`))[0].n;
  } catch (e) {
    s.dbError = String(e.message ?? e).slice(0, 120);
  } finally {
    await c.end().catch(() => {});
  }
  return s;
}

const summary = (s) =>
  `${s.t}  backend=${s.backend || 'DOWN'} ui=${s.ui || 'DOWN'} db=${s.db ? 'ok' : 'no'}  changes=${JSON.stringify(s.changes ?? {})}  conflicts=${s.conflictsOpen ?? '?'}  starts=${s.starts} errors=${s.errors}` +
  (s.leases?.length ? `  leases=${s.leases.map((l) => `${l.entity}:${l.prefix || 'cloud'}${l.remaining}`).join(',')}` : '');

function report() {
  if (!existsSync(file)) return console.error('No samples yet.');
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const samples = rows.filter((r) => !r.mark);
  const marks = rows.filter((r) => r.mark);
  console.log(`Samples: ${samples.length}   Markers: ${marks.map((m) => `${m.t.slice(11, 19)} ${m.mark}`).join(' | ') || 'none'}`);
  const first = samples[0];
  const last = samples.at(-1);
  if (!first) return;
  const hours = (new Date(last.t) - new Date(first.t)) / 3.6e6;
  const gaps = [];
  for (let i = 1; i < samples.length; i++) {
    const g = new Date(samples[i].t) - new Date(samples[i - 1].t);
    if (g > 3 * intervalMs) gaps.push(`${samples[i - 1].t.slice(11, 19)}->${samples[i].t.slice(11, 19)}`);
  }
  const pend = (r) => r.changes?.PENDING ?? 0;
  const downs = samples.filter((r) => r.db && (!r.backend || !r.ui)).length;
  const checks = [
    ['Span of the run', `${hours.toFixed(2)} h`, hours >= 3.9 ? 'PASS' : 'INFO'],
    ['Samples with the database up but backend or UI down', String(downs), downs === 0 ? 'PASS' : 'CHECK'],
    ['Backend starts in backend.log (1 per launch; more = a crash restart)', String(last.starts), 'INFO'],
    ['ERROR lines in backend.log', String(last.errors), last.errors === 0 ? 'PASS' : 'CHECK'],
    ['Open conflicts at the end', String(last.conflictsOpen ?? '?'), last.conflictsOpen === 0 ? 'PASS' : 'CHECK'],
    ['PENDING changes first -> last', `${pend(first)} -> ${pend(last)}`, 'INFO'],
    ['PARKED changes at the end', String(last.changes?.PARKED ?? 0), (last.changes?.PARKED ?? 0) === 0 ? 'PASS' : 'CHECK'],
    ['Sampling gaps longer than 3 intervals (app closed on purpose is fine)', gaps.join(', ') || 'none', gaps.length ? 'INFO' : 'PASS'],
  ];
  for (const [name, val, res] of checks) console.log(`${res.padEnd(5)} ${name}: ${val}`);
  console.log('\nPENDING over time (every 6th sample):');
  samples.filter((_, i) => i % 6 === 0).forEach((r) => console.log(`  ${r.t.slice(11, 19)}  pending=${pend(r)} sent=${r.changes?.SENT ?? 0} maxSeq=${r.maxSeq ?? '?'}`));
  console.log('\nLast leases:');
  (last.leases ?? []).forEach((l) => console.log(`  ${l.entity}  prefix=${l.prefix || '(cloud block)'}  ${l.rangeStart}-${l.rangeEnd} next=${l.nextValue} remaining=${l.remaining}`));
  console.log('\nThe manual checks in desktop/SOAK-TEST.md (login, document numbers, quit and relaunch, reconnect) still have to be ticked by you.');
}

if (flag('report')) report();
else if (opt('mark')) {
  appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), mark: opt('mark') }) + '\n');
  console.log('marked');
} else if (flag('once')) {
  const s = await sample();
  console.log(summary(s));
  console.log(JSON.stringify(s, null, 2));
} else {
  console.log(`Sampling every ${intervalMs / 1000}s into ${file} (Ctrl+C to stop; the app is not affected)`);
  for (;;) {
    const s = await sample();
    appendFileSync(file, JSON.stringify(s) + '\n');
    console.log(summary(s));
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
