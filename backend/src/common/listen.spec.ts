import { createServer } from 'http';
import { AddressInfo } from 'net';
import { listen } from './listen';

/** Which addresses the server answers on: this PC only in the desktop app, the network elsewhere. */
describe('listen', () => {
  const saved = process.env.DESKTOP_MODE;
  afterEach(() => {
    if (saved === undefined) delete process.env.DESKTOP_MODE;
    else process.env.DESKTOP_MODE = saved;
  });

  async function boundAddress() {
    const server = createServer();
    await listen(
      { listen: (port, host?) => new Promise<void>((done) => server.listen({ port: Number(port), host }, done)) },
      0,
    );
    const { address } = server.address() as AddressInfo;
    await new Promise((done) => server.close(done));
    return address;
  }

  it('stays on this PC in the desktop app', async () => {
    process.env.DESKTOP_MODE = '1';
    expect(await boundAddress()).toBe('127.0.0.1');
  });

  it('is reachable from the network elsewhere', async () => {
    delete process.env.DESKTOP_MODE;
    expect(['::', '0.0.0.0']).toContain(await boundAddress());
  });
});
