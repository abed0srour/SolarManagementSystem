import { Prisma } from '@prisma/client';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import type { Pool } from 'pg';
import { CLOUD_ONLY_TABLES, DEVICE_LOCAL_SETTING_KEY, dependencyOrder, feedTriggerSql, PULL_ONLY_TABLES, PUSHED_TABLES, SNAPSHOT_TABLES, triggerSql } from './sync-tables';
import { pgAvailable, TestCluster } from './test-harness';

/**
 * Guards that no model can slip out of offline sync unnoticed, and that the
 * generated trigger script is current and complete. Real Postgres 17.
 */
const d = pgAvailable ? describe : describe.skip;
jest.setTimeout(120_000);

const cluster = new TestCluster();
let local: Pool;
let cloud: Pool;
const synced = [...PUSHED_TABLES, ...PULL_ONLY_TABLES];

d('sync table classification', () => {
  beforeAll(async () => {
    await cluster.start();
    const p = await cluster.pair();
    local = p.local;
    cloud = p.cloud;
    local.on('error', () => undefined);
    cloud.on('error', () => undefined);
  }, 240_000);
  afterAll(async () => {
    await local?.end();
    await cloud?.end();
    await cluster.stop();
  });

  it('keeps the device-local Setting pattern in the capture trigger identical to the one the cloud enforces', () => {
    const sql = readFileSync(join(resolve(__dirname, '../../../..'), 'desktop/sql/001_sync_infrastructure.sql'), 'utf8');
    expect(sql).toContain(`~ '${DEVICE_LOCAL_SETTING_KEY.source.replace('\\.', '\\.')}'`);
  });

  it('puts every Prisma model in exactly one list', () => {
    const models = Prisma.dmmf.datamodel.models.map((m) => m.name).sort();
    const all = [...PUSHED_TABLES, ...PULL_ONLY_TABLES, ...CLOUD_ONLY_TABLES];
    expect(new Set(all).size).toBe(all.length); // no table listed twice
    expect([...all].sort()).toEqual(models);
  });

  it('every pushed table has an id and a tenantId to check against', async () => {
    const res = await local.query(
      `SELECT table_name, array_agg(column_name::text) cols FROM information_schema.columns
        WHERE table_schema='public' AND table_name = ANY($1) GROUP BY table_name`,
      [[...PUSHED_TABLES, 'NumberSequence']],
    );
    const bad = res.rows.filter((r) => !r.cols.includes('id') || !r.cols.includes('tenantId')).map((r) => r.table_name);
    expect(bad).toEqual([]);
    expect(res.rows.length).toBe(PUSHED_TABLES.length + 1);
  });

  it('no synced table points at a table that is never copied to the desktop', async () => {
    const res = await local.query(
      `SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
         FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE c.contype = 'f' AND n.nspname = 'public'`,
    );
    const unq = (s: string) => s.replace(/"/g, '');
    const orphans = res.rows
      .map((r) => ({ child: unq(r.child), parent: unq(r.parent) }))
      .filter((e) => synced.includes(e.child as never) && !synced.includes(e.parent as never));
    expect(orphans).toEqual([]);
  });

  it('can order every synced table parents-first', async () => {
    const res = await local.query(
      `SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
         FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE c.contype='f' AND n.nspname='public'`,
    );
    const edges = res.rows.map((r) => ({ child: r.child.replace(/"/g, ''), parent: r.parent.replace(/"/g, '') }));
    const order = dependencyOrder(edges, synced);
    expect(order.length).toBe(synced.length);
    for (const e of edges) {
      if (e.child === e.parent || !synced.includes(e.child as never) || !synced.includes(e.parent as never)) continue;
      expect(order.indexOf(e.parent)).toBeLessThan(order.indexOf(e.child));
    }
  });

  it('has a capture trigger on exactly the pushed tables', async () => {
    const res = await local.query(
      `SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = 'sync_capture_trg' ORDER BY 1`,
    );
    expect(res.rows.map((r) => r.relname)).toEqual([...PUSHED_TABLES].sort());
  });

  it('keeps desktop/sql/002_sync_triggers.sql in step with the list', () => {
    const file = readFileSync(resolve(join(__dirname, '../../../../desktop/sql/002_sync_triggers.sql')), 'utf8');
    expect(file.replace(/\r\n/g, '\n')).toBe(triggerSql());
  });

  it('keeps desktop/sql/004_cloud_feed_triggers.sql in step with the list', () => {
    const file = readFileSync(resolve(join(__dirname, '../../../../desktop/sql/004_cloud_feed_triggers.sql')), 'utf8');
    expect(file.replace(/\r\n/g, '\n')).toBe(feedTriggerSql());
  });

  it('has a change-feed trigger on exactly the snapshot tables of the cloud, and none on the desktop', async () => {
    const sql = `SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = 'sync_feed_trg' ORDER BY 1`;
    expect((await cloud.query(sql)).rows.map((r) => r.relname)).toEqual([...SNAPSHOT_TABLES].sort());
    expect((await local.query(sql)).rows).toEqual([]);
  });

  it('every snapshot table is a real table named like its model, filterable by one tenant column, with single-column foreign keys', async () => {
    const res = await local.query(
      `SELECT table_name, array_agg(column_name::text) cols FROM information_schema.columns WHERE table_schema='public' AND table_name = ANY($1) GROUP BY table_name`,
      [[...SNAPSHOT_TABLES]],
    );
    expect(res.rows.map((r) => r.table_name).sort()).toEqual([...SNAPSHOT_TABLES].sort());
    for (const r of res.rows) expect(r.cols).toContain(r.table_name === 'Tenant' ? 'id' : 'tenantId');
    const multi = await local.query(
      `SELECT c.conrelid::regclass::text t FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE c.contype = 'f' AND n.nspname = 'public' AND array_length(c.conkey, 1) > 1`,
    );
    expect(multi.rows).toEqual([]); // the loader's foreign-key check and the cascade guard handle single-column keys
  });
});
