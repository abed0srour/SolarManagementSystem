import { SyncScheduler } from './core/scheduler';
import { blockWritesWhileDownloading, setDownloading } from './loading-guard';

describe('while the store is downloading', () => {
  const answer = (method: string, originalUrl: string) => {
    let status = 200;
    const res = { status: (s: number) => ((status = s), { json: () => undefined }) };
    blockWritesWhileDownloading({ method, originalUrl } as never, res as never, () => undefined);
    return status;
  };
  afterEach(() => setDownloading(false));

  it('refuses to save, but lets screens read and staff sign in', () => {
    expect(answer('POST', '/api/sales-orders')).toBe(200);
    setDownloading(true);
    expect(answer('POST', '/api/sales-orders')).toBe(503);
    expect(answer('POST', '/api/sync/run')).toBe(503);
    expect(answer('GET', '/api/sales-orders')).toBe(200);
    expect(answer('POST', '/api/auth/session')).toBe(200);
    expect(answer('POST', '/api/sync/bootstrap')).toBe(200);
  });

  it('runs no sync cycle beside the download', async () => {
    const ran: string[] = [];
    const scheduler = new SyncScheduler(async () => (ran.push('cycle'), { outcome: 'OK' as const }), { debounceMs: 1, maxWaitMs: 1 });
    await scheduler.exclusive(async () => {
      scheduler.trigger();
      void scheduler.now();
      await new Promise((r) => setTimeout(r, 20));
      ran.push('download');
    });
    await scheduler.idle();
    expect(ran).toEqual(['download', 'cycle']);
    scheduler.dispose();
  });
});
