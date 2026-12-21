#!/usr/bin/env node
/**
 * Puts a Postgres 17 into desktop/pgsql (bin, lib, share). Nothing here is committed to git: the folder is
 * ignored, and this script is how every developer and the installer build get the same copy.
 *
 *   node desktop/scripts/setup-pgsql.mjs --from "C:\Program Files\PostgreSQL\17"
 *       copy from an existing Postgres 17 install (fastest for development)
 *   node desktop/scripts/setup-pgsql.mjs --zip <file.zip> --sha256 <hash>
 *       unpack the EnterpriseDB "binaries" zip you downloaded; the hash is checked first
 *   node desktop/scripts/setup-pgsql.mjs --url <https://...zip> --sha256 <hash>
 *       download that zip, check the hash, unpack
 *
 * A download is only used when its SHA-256 matches the one you pass (take it from the publisher's page), so a
 * swapped or damaged file is never unpacked. Re-running replaces desktop/pgsql with a clean copy.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'pgsql');
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);
const REQUIRED = ['postgres', 'initdb', 'pg_ctl', 'pg_dump', 'pg_restore'];

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (m) => {
  console.error(m);
  process.exit(1);
};

let source = opt('from');
const zip = opt('zip');
const url = opt('url');
const sha = opt('sha256')?.toLowerCase();
let work = '';

if (!source) {
  let file = zip;
  if (!file && url) {
    if (!sha) fail('--url needs --sha256 (the hash from the publisher), so a wrong file is never used.');
    work = mkdtempSync(join(tmpdir(), 'pgsql-dl-'));
    file = join(work, 'pg.zip');
    console.log(`Downloading ${url} ...`);
    const res = await fetch(url);
    if (!res.ok) fail(`Download failed: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  if (!file) fail('Give one of --from <Postgres 17 folder>, --zip <file> --sha256 <hash>, or --url <link> --sha256 <hash>.');
  if (!sha) fail('--zip needs --sha256 (the hash from the publisher).');
  const got = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (got !== sha) fail(`The file's SHA-256 is ${got}, not ${sha}. Not unpacking it.`);
  work ||= mkdtempSync(join(tmpdir(), 'pgsql-zip-'));
  const out = join(work, 'x');
  mkdirSync(out, { recursive: true });
  const t = spawnSync('tar', ['-xf', file, '-C', out], { stdio: 'inherit' }); // Windows 10+ ships tar, which reads zip
  if (t.status !== 0) fail('Could not unpack the zip.');
  source = existsSync(join(out, 'pgsql')) ? join(out, 'pgsql') : out;
}

for (const n of ['bin', 'lib', 'share']) if (!existsSync(join(source, n))) fail(`${source} has no "${n}" folder; is it a Postgres install?`);
for (const n of REQUIRED) if (!existsSync(join(source, 'bin', exe(n)))) fail(`${exe(n)} is missing from ${join(source, 'bin')}`);

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const n of ['bin', 'lib', 'share']) cpSync(join(source, n), join(target, n), { recursive: true });
if (work) rmSync(work, { recursive: true, force: true });

const v = spawnSync(join(target, 'bin', exe('postgres')), ['--version'], { encoding: 'utf8' });
const text = (v.stdout || '').trim();
if (!/ 17\./.test(text)) fail(`Expected Postgres 17 but got: ${text || v.stderr}. Removing nothing; check the source.`);
console.log(`Ready: ${target}\n${text}`);
