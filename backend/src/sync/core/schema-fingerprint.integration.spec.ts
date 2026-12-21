import { Pool } from 'pg';
import { schemaFingerprint } from './schema-fingerprint';
import { pgAvailable, TestCluster } from './test-harness';

const d = pgAvailable ? describe : describe.skip;

d('schema fingerprint and the desktop migration bookkeeping', () => {
  const cluster = new TestCluster();
  let cloud: Pool;
  let local: Pool;

  beforeAll(async () => {
    await cluster.start();
  }, 120_000);
  afterAll(async () => {
    await cluster.stop();
  });
  beforeEach(async () => {
    ({ cloud, local } = await cluster.pair());
    // Same statement as the desktop runner (desktop/src/migrations.ts): only the PC has this table.
    await local.query(`CREATE TABLE desktop_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now(), checksum text)`);
  });
  afterEach(async () => {
    await cloud.end();
    await local.end();
  });

  it('matches the cloud although only the desktop has desktop_migrations', async () => {
    expect(await schemaFingerprint(local)).toBe(await schemaFingerprint(cloud));
  });

  it.each([
    ['a new business column', `ALTER TABLE "Category" ADD COLUMN "extra" text`],
    ['a new business index', `CREATE INDEX "Category_extra_idx" ON "Category" ("name", "id")`],
    ['a table with a similar name', `CREATE TABLE desktop_migrations_extra (id text PRIMARY KEY)`],
  ])('still differs for %s', async (_what, sql) => {
    await local.query(sql);
    expect(await schemaFingerprint(local)).not.toBe(await schemaFingerprint(cloud));
  });
});
