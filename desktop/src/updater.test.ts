import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { loadConfig } from './config';
import { setupUpdater, UpdaterLike } from './updater';

function fake(over: Partial<{ check: () => Promise<unknown> }> = {}) {
  const calls: string[] = [];
  const u = Object.assign(new EventEmitter(), {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    setFeedURL: (o: { url: string }) => calls.push(`feed:${o.url}`),
    checkForUpdates: over.check ?? (async () => calls.push('check')),
    downloadUpdate: async () => calls.push('download'),
    quitAndInstall: () => calls.push('install'),
  }) as unknown as UpdaterLike;
  return { u, calls };
}
const base = (u: UpdaterLike, extra = {}) => ({ updater: u, isPackaged: true, enabled: true, log: () => {}, ask: async () => true, delayMs: 60_000, ...extra });

describe('auto-update', () => {
  it('does nothing in a dev run, or when not switched on', async () => {
    const a = fake();
    assert.equal(setupUpdater(base(a.u, { isPackaged: false })).active, false);
    const b = fake();
    const lines: string[] = [];
    const h = setupUpdater(base(b.u, { enabled: false, log: (l: string) => lines.push(l) }));
    await h.check();
    assert.equal(h.active, false);
    assert.deepEqual(a.calls.concat(b.calls), []);
    assert.match(lines[0], /off/);
  });

  it('never downloads or installs on its own, and turns the risky defaults off', async () => {
    const { u, calls } = fake();
    const h = setupUpdater(base(u));
    assert.equal(u.autoDownload, false);
    assert.equal(u.autoInstallOnAppQuit, false);
    assert.equal(u.allowPrerelease, false);
    await h.check();
    assert.deepEqual(calls, ['check']);
    h.stop();
  });

  it('asks before downloading and again before installing', async () => {
    const { u, calls } = fake();
    const asked: string[] = [];
    const h = setupUpdater(base(u, { ask: async (m: string) => (asked.push(m), true) }));
    u.emit('update-available', { version: '1.2.0' });
    await new Promise((r) => setTimeout(r, 10));
    u.emit('update-downloaded', { version: '1.2.0' });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ['download', 'install']);
    assert.equal(asked.length, 2);
    h.stop();
  });

  it('closes the app before starting the installer, and starts nothing if the person keeps working', async () => {
    const { u, calls } = fake();
    let allow = false;
    const h = setupUpdater(base(u, { beforeInstall: async () => (calls.push('close'), allow) }));
    u.emit('update-downloaded', { version: '1.2.0' });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ['close']);
    allow = true;
    h.install();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ['close', 'close', 'install']);
    h.stop();
  });

  it('"Not now" and "Later" change nothing', async () => {
    const { u, calls } = fake();
    const h = setupUpdater(base(u, { ask: async () => false }));
    u.emit('update-available', { version: '1.2.0' });
    u.emit('update-downloaded', { version: '1.2.0' });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, []);
    h.stop();
  });

  it('offline or a bad feed is one log line, not a crash, and a later check still works', async () => {
    let n = 0;
    const lines: string[] = [];
    const { u } = fake({
      check: async () => {
        if (n++ === 0) throw new Error('net::ERR_INTERNET_DISCONNECTED');
      },
    });
    const h = setupUpdater(base(u, { log: (l: string) => lines.push(l) }));
    await h.check();
    u.emit('error', new Error('Cannot find latest.yml'));
    await h.check();
    assert.equal(n, 2);
    assert.ok(lines.some((l) => /ERR_INTERNET_DISCONNECTED/.test(l)));
    assert.ok(lines.some((l) => /latest\.yml/.test(l)));
    h.stop();
  });

  it('tells the Settings screen what is happening, and shows no pop-up when a person asked', async () => {
    const { u, calls } = fake();
    const seen: string[] = [];
    const asked: string[] = [];
    const h = setupUpdater(base(u, { onState: (s: { status: string; percent?: number }) => seen.push(s.percent ? `${s.status}:${s.percent}` : s.status), ask: async (m: string) => (asked.push(m), true) }));
    await h.check(true);
    u.emit('update-available', { version: '1.2.0' });
    assert.deepEqual(h.state(), { status: 'available', version: '1.2.0' });
    h.install(); // nothing downloaded yet
    await h.download();
    u.emit('download-progress', { percent: 41.6 });
    await h.download(); // a second press does not start it again
    u.emit('update-downloaded', { version: '1.2.0' });
    h.install();
    assert.deepEqual(calls, ['check', 'download', 'install']);
    assert.deepEqual(seen, ['checking', 'available', 'downloading', 'downloading:42', 'ready']);
    assert.deepEqual(asked, []);
    h.stop();
  });

  it('keeps looking while the app is open, but offers each version only once', async () => {
    let n = 0;
    const asked: string[] = [];
    const fx = fake({ check: async () => (n++, fx.u.emit('update-available', { version: '1.2.0' })) });
    const h = setupUpdater(base(fx.u, { delayMs: 1, everyMs: 5, ask: async (m: string) => (asked.push(m), false) }));
    await new Promise((r) => setTimeout(r, 80));
    h.stop();
    assert.ok(n > 2, `checked ${n} times`);
    assert.equal(asked.length, 1);
  });

  it('uses a custom feed only when given', () => {
    const a = fake();
    setupUpdater(base(a.u, { feedUrl: 'https://updates.example/solar' })).stop();
    assert.deepEqual(a.calls, ['feed:https://updates.example/solar']);
    const b = fake();
    setupUpdater(base(b.u)).stop();
    assert.deepEqual(b.calls, []);
  });

  it('config: opt-in flag and https-only feed', () => {
    const c = loadConfig('C:/nonexistent-dir', { AUTO_UPDATE: '1', UPDATE_FEED_URL: 'http://insecure.example' });
    assert.equal(c.autoUpdate, true);
    assert.equal(c.updateFeedUrl, '');
    assert.equal(loadConfig('C:/nonexistent-dir', {}).autoUpdate, false);
    assert.equal(loadConfig('C:/nonexistent-dir', { UPDATE_FEED_URL: 'https://ok.example/x' }).updateFeedUrl, 'https://ok.example/x');
  });
});
