import { SyncService } from './sync.service';

/** A PC holds one store: another store's account must not be able to sync on it. */
describe('one store per computer', () => {
  const before = process.env.DESKTOP_MODE;
  beforeAll(() => (process.env.DESKTOP_MODE = '1'));
  afterAll(() => (process.env.DESKTOP_MODE = before));

  const holding = (loaded?: string, unsent?: string) => {
    const service = new SyncService();
    (service as any).localPool = {
      query: async (sql: string) =>
        sql.includes('"SyncState"')
          ? { rows: loaded ? [{ key: 'snapshot.tenantId', value: loaded }] : [] }
          : { rows: unsent ? [{ tenantId: unsent }] : [] },
      end: async () => undefined,
    };
    return service;
  };

  it('lets the store that is loaded sync, and nobody else', async () => {
    await expect(holding('a').assertSameStore('a')).resolves.toBeUndefined();
    await expect(holding('a').assertSameStore('b')).rejects.toThrow(/another store/);
    await expect(holding('a').assertSameStore(null)).rejects.toThrow(/another store/);
  });

  it('still knows the store from unsent work when no copy is marked as loaded', async () => {
    await expect(holding(undefined, 'a').assertSameStore('b')).rejects.toThrow(/another store/);
  });

  it('lets a new computer download any store', async () => {
    await expect(holding().assertSameStore('b')).resolves.toBeUndefined();
  });
});
