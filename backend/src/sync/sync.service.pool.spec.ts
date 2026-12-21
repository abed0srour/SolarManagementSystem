import type { Pool } from 'pg';
import { SyncService } from './sync.service';

/** No database needed: a pool does not connect until it is first used. */
describe('sync database pools', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it.each(['cloud', 'local'] as const)('a dropped idle connection on the %s pool does not crash the process', async (side) => {
    process.env.SYNC_CLOUD_ENABLED = '1';
    process.env.DESKTOP_MODE = '1';
    process.env.DIRECT_URL = process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none';
    const service = new SyncService();
    const pool = (service as unknown as Record<'cloud' | 'local', () => Pool>)[side]();
    // An EventEmitter with no 'error' listener throws here.
    expect(() => pool.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
    service.onModuleDestroy();
  });
});
