import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, Server } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, it } from 'node:test';
import { freePort, PostgresManager } from './postgres-manager';

const BIN = process.env.SYNC_TEST_PG_BIN ?? 'C:\\Program Files\\PostgreSQL\\17\\bin';

/** Holds a port for the length of a test, the way another program or a Windows reservation would. */
const occupy = () =>
  new Promise<{ server: Server; port: number }>((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }));
  });

describe('local database port', () => {
  it('keeps the preferred port when it can be used, and picks another when it cannot', async () => {
    const { server, port } = await occupy();
    const other = await freePort(port);
    assert.notEqual(other, port);
    server.close();
    await new Promise((r) => server.once('close', r));
    assert.equal(await freePort(port), port);
  });

  it('starts on another port, finds the server still running next time, and starts again after it stopped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-pg-'));
    const data = join(root, 'pgdata');
    const { server, port } = await occupy();
    const lines: string[] = [];
    const first = new PostgresManager(BIN, data, port);
    let second: PostgresManager | undefined;
    try {
      await first.start((l) => lines.push(l));
      assert.notEqual(first.port, port);
      assert.match(lines.join('\n'), /cannot be used/);

      // The app was killed and opened again: same server, same port, no second start.
      second = new PostgresManager(BIN, data, port);
      await second.start((l) => lines.push(l));
      assert.equal(second.port, first.port);
      assert.match(lines.join('\n'), /still running/);
      second.stop();

      // A pid file left behind by a power cut, pointing at a port someone else holds.
      writeFileSync(join(data, 'postmaster.pid'), `999999\n${data}\n0\n${port}\n`);
      const third = new PostgresManager(BIN, data, port);
      second = third;
      await third.start();
      assert.notEqual(third.port, port);
    } finally {
      second?.stop();
      first.stop();
      server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
