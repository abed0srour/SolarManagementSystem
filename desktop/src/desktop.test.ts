import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, it } from 'node:test';
import { loadConfig } from './config';
import { portTaken } from './postgres-manager';
import { listening, Supervisor } from './supervisor';
import { Cipher, loadOrCreateVaultKey } from './vault-key';

const tmp = () => mkdtempSync(join(tmpdir(), 'desktop-test-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Stand-in for DPAPI: reversible, but the stored bytes do not contain the plain text. */
const fakeCipher = (available = true): Cipher => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from(Buffer.from(s).reverse().map((b) => b ^ 0x5a)),
  decryptString: (b) => {
    if (b.toString() === 'garbage') throw new Error('cannot decrypt');
    return Buffer.from(Buffer.from(b).map((x) => x ^ 0x5a)).reverse().toString();
  },
});

describe('vault key', () => {
  it('creates a 32-byte key, stores it wrapped, and returns the same key next time', () => {
    const dir = tmp();
    const a = loadOrCreateVaultKey(dir, fakeCipher());
    assert.equal(a.created, true);
    assert.equal(Buffer.from(a.key, 'base64').length, 32);
    assert.ok(!readFileSync(join(dir, 'vault.key')).toString('latin1').includes(a.key), 'plain key must not be on disk');
    const b = loadOrCreateVaultKey(dir, fakeCipher());
    assert.deepEqual({ key: b.key, created: b.created }, { key: a.key, created: false });
  });

  it('refuses to run without secure storage and writes nothing', () => {
    const dir = tmp();
    assert.throws(() => loadOrCreateVaultKey(dir, fakeCipher(false)), /DPAPI/);
    assert.equal(existsSync(join(dir, 'vault.key')), false);
  });

  it('replaces an unreadable key, keeps the old file aside, and says so', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'vault.key'), 'garbage');
    const r = loadOrCreateVaultKey(dir, fakeCipher());
    assert.equal(r.replacedUnreadable, true);
    assert.equal(Buffer.from(r.key, 'base64').length, 32);
    assert.ok(readdirSync(dir).some((f) => f.startsWith('vault.key.unreadable-')));
    assert.equal(loadOrCreateVaultKey(dir, fakeCipher()).key, r.key);
  });

  it('replaces a key of the wrong length', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'vault.key'), fakeCipher().encryptString('c2hvcnQ='));
    assert.equal(loadOrCreateVaultKey(dir, fakeCipher()).replacedUnreadable, true);
  });
});

describe('config', () => {
  it('reads the file, lets environment variables win, and lists what is missing', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'desktop-config.json'), JSON.stringify({ SYNC_CLOUD_URL: 'https://file.example', SUPABASE_URL: 'https://sb.example' }));
    const c = loadConfig(dir, { SYNC_CLOUD_URL: 'https://env.example' });
    assert.equal(c.syncCloudUrl, 'https://env.example');
    assert.equal(c.supabaseUrl, 'https://sb.example');
    assert.deepEqual(c.missing, ['SUPABASE_ANON_KEY']);
  });

  it('layers the installed defaults under the user file', () => {
    const shipped = tmp();
    const user = tmp();
    writeFileSync(join(shipped, 'desktop-config.json'), JSON.stringify({ SYNC_CLOUD_URL: 'https://shipped.example', SUPABASE_URL: 'https://sb.example', SUPABASE_ANON_KEY: 'anon' }));
    writeFileSync(join(user, 'desktop-config.json'), JSON.stringify({ SYNC_CLOUD_URL: 'https://mine.example' }));
    const c = loadConfig(user, {}, shipped);
    assert.equal(c.syncCloudUrl, 'https://mine.example');
    assert.equal(c.supabaseUrl, 'https://sb.example');
    assert.deepEqual(c.missing, []);
    assert.equal(loadConfig(tmp(), {}, shipped).syncCloudUrl, 'https://shipped.example');
  });

  it('works with no file, uses default ports, and ignores bad port values', () => {
    const c = loadConfig(tmp(), { DESKTOP_BACKEND_PORT: 'abc', DESKTOP_PG_PORT: '99999' });
    assert.equal(c.backendPort, 4010);
    assert.equal(c.pgPort, 15432);
    assert.equal(c.frontendUrl, 'http://localhost:4011'); // the shell serves the built UI itself
    assert.equal(c.serveFrontend, true);
    assert.equal(c.missing.length, 3);
  });

  it('rejects a broken file instead of silently using defaults', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'desktop-config.json'), '{ nope');
    assert.throws(() => loadConfig(dir, {}), /not valid JSON/);
  });
});

const child = (script: string) => () => spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
/** Closes itself when the parent drops the channel, like the real backend. */
const POLITE = `process.on('disconnect',()=>process.exit(0)); setInterval(()=>{},1000)`;
/** Ignores the polite request, so only a kill ends it. */
const STUBBORN = `process.on('disconnect',()=>{}); setInterval(()=>{},1000)`;

describe('trusting the local servers', () => {
  const run = (script: string) => spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });

  it('is ready only when our own child says it is listening', async () => {
    const good = run(`setTimeout(()=>process.send({listening:true}),50); process.on('disconnect',()=>process.exit(0))`);
    await listening(good, 'The server', 5000);
    good.disconnect();
    await assert.rejects(listening(run('process.exit(1)'), 'The server', 5000), /stopped while starting/);
    const silent = run(`process.on('disconnect',()=>process.exit(0)); setInterval(()=>{},1000)`);
    await assert.rejects(listening(silent, 'The server', 100), /did not start/);
    silent.disconnect();
  });

  it('the screen server reports when it is really listening', async () => {
    const server = join(tmp(), 'server.js');
    writeFileSync(server, `require('http').createServer(()=>{}).listen(0, '127.0.0.1')`);
    const c = spawn(process.execPath, [join(__dirname, 'serve-frontend.js')], { env: { ...process.env, DESKTOP_FRONTEND_SERVER: server }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    await listening(c, 'The app screen', 5000);
    c.disconnect();
  });

  it('notices a port another program holds', async () => {
    const held = createServer();
    await new Promise<void>((r) => held.listen(0, '127.0.0.1', () => r()));
    const port = (held.address() as { port: number }).port;
    assert.equal(await portTaken(port), true);
    await new Promise((r) => held.close(r));
    assert.equal(await portTaken(port), false);
  });
});

describe('supervisor', () => {
  it('restarts a crashed process, then gives up after too many crashes in a row', async () => {
    const seen: string[] = [];
    const s = new Supervisor({ name: 't', start: child('setTimeout(()=>process.exit(1),60)'), ready: async () => {}, backoffMs: () => 10, maxCrashes: 3, onStatus: (x) => seen.push(x.state) });
    await s.start();
    for (let i = 0; i < 100 && s.status().state !== 'failed'; i++) await sleep(50);
    assert.equal(s.status().state, 'failed');
    assert.equal(s.status().restarts, 2);
    assert.ok(seen.includes('restarting'));
    assert.match(s.status().lastExit ?? '', /code 1/);
  });

  it('keeps a healthy process running and stops it politely without restarting it', async () => {
    let pid = 0;
    const s = new Supervisor({ name: 't', start: () => { const c = child(POLITE)(); pid = c.pid!; return c; }, ready: async () => {}, backoffMs: () => 10 });
    await s.start();
    assert.equal(s.status().state, 'running');
    assert.ok(alive(pid));
    await s.stop();
    assert.equal(s.status().state, 'stopped');
    await sleep(200);
    assert.equal(alive(pid), false);
    assert.equal(s.status().restarts, 0);
  });

  it('kills a process that ignores the polite request', async () => {
    let pid = 0;
    const s = new Supervisor({ name: 't', start: () => { const c = child(STUBBORN)(); pid = c.pid!; return c; }, ready: async () => {}, stopGraceMs: 300 });
    await s.start();
    await s.stop();
    await sleep(200);
    assert.equal(alive(pid), false, 'no orphan left behind');
    assert.equal(s.status().state, 'stopped');
  });

  it('a first start that never becomes ready fails and leaves nothing running', async () => {
    let pid = 0;
    const s = new Supervisor({ name: 't', start: () => { const c = child(POLITE)(); pid = c.pid!; return c; }, ready: async () => { throw new Error('never ready'); } });
    await assert.rejects(s.start(), /never ready/);
    await sleep(300);
    assert.equal(alive(pid), false);
    assert.equal(s.status().state, 'failed');
  });

  it('a crash while stopping does not trigger a restart', async () => {
    let starts = 0;
    const s = new Supervisor({ name: 't', start: () => { starts++; return child(POLITE)(); }, ready: async () => {}, backoffMs: () => 10 });
    await s.start();
    await s.stop();
    await sleep(200);
    assert.equal(starts, 1);
  });

  it('manual restart after failure starts a fresh process', async () => {
    let n = 0;
    const s = new Supervisor({ name: 't', start: () => (++n === 1 ? child('process.exit(1)')() : child(POLITE)()), ready: async () => {}, backoffMs: () => 10, maxCrashes: 1 });
    await s.start();
    for (let i = 0; i < 60 && s.status().state !== 'failed'; i++) await sleep(50);
    assert.equal(s.status().state, 'failed');
    await s.restart();
    assert.equal(s.status().state, 'running');
    await s.stop();
  });
});
