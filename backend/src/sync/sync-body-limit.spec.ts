import express from 'express';
import type { AddressInfo } from 'net';
import { gzipSync } from 'zlib';
import { useSyncBodyLimit } from './sync-body-limit';

it('takes a batch bigger than the host allows uncompressed, when it is sent compressed', async () => {
  const app = express();
  useSyncBodyLimit(app as never);
  app.post('/api/sync/push', (req, res) => void res.json({ received: req.body.text.length }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const body = gzipSync(JSON.stringify({ text: 'x'.repeat(6_000_000) }));
  expect(body.length).toBeLessThan(1_000_000);
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sync/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    body,
  });
  expect(await res.json()).toEqual({ received: 6_000_000 });
  server.close();
});
