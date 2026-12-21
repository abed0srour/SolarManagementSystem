import { ChildProcess, spawn } from 'child_process';
import { weightedAverageCost } from '../../common/costing';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { execFileSync } from 'child_process';
import { Client, Pool } from 'pg';
import { installNorm } from './normalize';

/**
 * A throwaway Postgres 17 for the sync tests: its own data directory and port,
 * never the developer database and never anything remote.
 *
 *   template  = Supabase migrations + auth stub + seed rows + sync tables
 *   cloud     = copy of template + the cloud change feed (SyncFeed and its triggers)
 *   local     = copy of template + capture triggers
 *
 * Copying a template makes each test start from an identical, clean pair.
 */
export const PG_BIN = process.env.SYNC_TEST_PG_BIN ?? 'C:\\Program Files\\PostgreSQL\\17\\bin';
export const pgAvailable = existsSync(join(PG_BIN, process.platform === 'win32' ? 'postgres.exe' : 'postgres'));

const ROOT = resolve(__dirname, '../../../..');
export const TENANT = '11111111-1111-1111-1111-111111111111';
export const OTHER_TENANT = '22222222-2222-2222-2222-222222222222';

export class TestCluster {
  dir = '';
  port = 0;
  proc: ChildProcess | null = null;
  private dbCount = 0;

  async start(port?: number) {
    this.dir = mkdtempSync(join(tmpdir(), 'sync-pg-'));
    execFileSync(join(PG_BIN, 'initdb'), ['-D', this.dir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8'], { stdio: 'ignore' });
    // Test files run in parallel and Windows reserves some port ranges: if a port cannot be bound, try another.
    for (let attempt = 1; ; attempt++) {
      this.port = port ?? 54000 + Math.floor(Math.random() * 900);
      try {
        await this.boot();
        break;
      } catch (e) {
        if (attempt >= 8 || port !== undefined) throw e;
      }
    }
    await this.buildTemplate();
  }

  /** Start (or restart after a crash) the server and wait until it accepts connections. */
  async boot() {
    const log = openSync(join(this.dir, 'server.log'), 'a');
    this.proc = spawn(join(PG_BIN, 'postgres'), ['-D', this.dir, '-p', String(this.port), '-c', 'listen_addresses=127.0.0.1'], {
      stdio: ['ignore', log, log],
    });
    closeSync(log);
    let exited = false;
    this.proc.once('exit', () => (exited = true));
    // About 5 minutes: recovering from a kill took ~75 s on Windows once a whole test file had filled the cluster.
    for (let i = 0; i < 1500 && !exited; i++) {
      try {
        const c = new Client({ host: '127.0.0.1', port: this.port, user: 'postgres', database: 'postgres' });
        await c.connect();
        await c.end();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const tail = readFileSync(join(this.dir, 'server.log'), 'utf8').split('\n').slice(-15).join('\n');
    throw new Error('test postgres did not start. Log tail:\n' + tail);
  }

  /** Hard kill: no shutdown, no checkpoint. This is what a power cut looks like to Postgres. */
  async crash() {
    const p = this.proc;
    if (!p) return;
    const exited = new Promise((r) => p.once('exit', r));
    p.kill('SIGKILL'); // TerminateProcess on Windows
    await exited;
    // Backends notice the postmaster is gone and exit; give them a moment to release the data dir lock.
    await new Promise((r) => setTimeout(r, 1500));
    this.proc = null;
  }

  async stop() {
    if (this.proc) {
      try {
        execFileSync(join(PG_BIN, 'pg_ctl'), ['-D', this.dir, '-m', 'immediate', 'stop'], { stdio: 'ignore' });
      } catch {
        this.proc.kill('SIGKILL');
      }
      this.proc = null;
    }
    await new Promise((r) => setTimeout(r, 500));
    try {
      rmSync(this.dir, { recursive: true, force: true });
    } catch {
      /* best effort: it is a temp dir */
    }
  }

  url(db: string) {
    return { host: '127.0.0.1', port: this.port, user: 'postgres', database: db };
  }

  private async admin<T>(fn: (c: Client) => Promise<T>) {
    const c = new Client(this.url('postgres'));
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  private async runSql(db: string, sql: string) {
    const c = new Client(this.url(db));
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  }

  private async buildTemplate() {
    await this.admin((c) => c.query('CREATE DATABASE tmpl'));
    const files = [
      join(ROOT, 'desktop/sql/000_auth_stub.sql'),
      ...readdirSync(join(ROOT, 'supabase/migrations'))
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .map((f) => join(ROOT, 'supabase/migrations', f)),
    ];
    for (const f of files) await this.runSql('tmpl', readFileSync(f, 'utf8'));
    await this.runSql('tmpl', SEED);
    await this.runSql('tmpl', readFileSync(join(ROOT, 'desktop/sql/001_sync_infrastructure.sql'), 'utf8'));
    await this.admin((c) => c.query('CREATE DATABASE tmpl_local TEMPLATE tmpl'));
    await this.admin((c) => c.query('CREATE DATABASE tmpl_cloud TEMPLATE tmpl'));
    // The cloud also keeps a change feed (staging only until promoted; see 003).
    await this.runSql('tmpl_cloud', readFileSync(join(ROOT, 'desktop/sql/003_cloud_feed.sql'), 'utf8'));
    await this.runSql('tmpl_cloud', readFileSync(join(ROOT, 'desktop/sql/004_cloud_feed_triggers.sql'), 'utf8'));
    await this.runSql('tmpl_cloud', readFileSync(join(ROOT, 'desktop/sql/005_number_grant_cloud.sql'), 'utf8'));
    await this.runSql('tmpl_local', readFileSync(join(ROOT, 'desktop/sql/002_sync_triggers.sql'), 'utf8'));
    await this.runSql('tmpl_local', readFileSync(join(ROOT, 'desktop/sql/006_device_credential.sql'), 'utf8'));
  }

  /** A fresh, identical cloud + local pair. */
  async pair(): Promise<{ cloud: Pool; local: Pool; localName: string; cloudName: string }> {
    const n = ++this.dbCount;
    const cloudName = `cloud_${n}`;
    const localName = `local_${n}`;
    await this.admin(async (c) => {
      await c.query(`CREATE DATABASE ${cloudName} TEMPLATE tmpl_cloud`);
      await c.query(`CREATE DATABASE ${localName} TEMPLATE tmpl_local`);
    });
    return {
      cloud: new Pool({ ...this.url(cloudName), max: 4 }),
      local: new Pool({ ...this.url(localName), max: 4 }),
      cloudName,
      localName,
    };
  }
}

const SEED = `
INSERT INTO "Tenant" ("id","name","slug","updatedAt") VALUES
  ('${TENANT}','Alpha','alpha',now()), ('${OTHER_TENANT}','Beta','beta',now());
INSERT INTO "User" ("id","email","name","tenantId") VALUES ('u1','a@example.test','Admin','${TENANT}');
INSERT INTO "Category" ("id","name","tenantId") VALUES ('c1','Panels','${TENANT}');
INSERT INTO "SubCategory" ("id","categoryId","name","tenantId") VALUES ('sc1','c1','Mono','${TENANT}');
INSERT INTO "Supplier" ("id","name","tenantId") VALUES ('s1','Acme','${TENANT}');
INSERT INTO "Warehouse" ("id","name","tenantId") VALUES ('w1','Main','${TENANT}');
INSERT INTO "Product" ("id","sku","name","subCategoryId","costPrice","salePrice","tenantId")
  VALUES ('p1','SKU-1','Panel 400W','sc1',100,150,'${TENANT}');
`;

/**
 * A purchase order with one line, received in full, written the way the service
 * does: one transaction touching the order, its item, a goods receipt, stock and
 * the product's weighted-average cost.
 */
export async function createAndReceivePo(local: Pool, n: number, qty = 10, unitCost = 100 + n, withHistory = false) {
  const c = await local.connect();
  try {
    await c.query('BEGIN');
    // Cost first, against pre-receipt stock, exactly as the service orders it.
    const before = await c.query(
      `SELECT p."costPrice"::float8 AS cost, (SELECT COALESCE(sum("quantity"),0) FROM "StockLevel" WHERE "productId" = p."id")::float8 AS on_hand
         FROM "Product" p WHERE p."id" = 'p1'`,
    );
    const newCost = weightedAverageCost({
      onHand: before.rows[0].on_hand,
      oldCost: before.rows[0].cost,
      receivedQty: qty,
      receivedUnitCost: unitCost,
    });
    await c.query(`UPDATE "Product" SET "costPrice" = $1 WHERE "id" = 'p1'`, [newCost]);
    if (withHistory) {
      await c.query(
        `INSERT INTO "PriceHistory" ("id","productId","oldCostPrice","newCostPrice","reason","changedById","tenantId") VALUES ($1,'p1',$2,$3,'Weighted average','u1',$4)`,
        [`ph${n}`, before.rows[0].cost, newCost, TENANT],
      );
    }
    await c.query(
      `INSERT INTO "PurchaseOrder" ("id","number","supplierId","warehouseId","createdById","tenantId","total","subtotal","status")
       VALUES ($1,$2,'s1','w1','u1',$3,$4,$4,'RECEIVED')`,
      [`po${n}`, `PO-${n}`, TENANT, qty * 100],
    );
    await c.query(
      `INSERT INTO "PurchaseOrderItem" ("id","purchaseOrderId","productId","quantity","unitCost","lineTotal","receivedQty","tenantId")
       VALUES ($1,$2,'p1',$3,$6,$4,$3,$5)`,
      [`poi${n}`, `po${n}`, qty, qty * unitCost, TENANT, unitCost],
    );
    await c.query(
      `INSERT INTO "GoodsReceipt" ("id","purchaseOrderId","items","createdById","tenantId") VALUES ($1,$2,'[]'::jsonb,'u1',$3)`,
      [`gr${n}`, `po${n}`, TENANT],
    );
    await c.query(
      `INSERT INTO "StockLevel" ("id","productId","warehouseId","quantity","tenantId") VALUES ($1,'p1','w1',$2,$3)
       ON CONFLICT ("productId","warehouseId") DO UPDATE SET "quantity" = "StockLevel"."quantity" + EXCLUDED."quantity"`,
      [`sl${n}`, qty, TENANT],
    );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** The pending log in the wire format the desktop sends, for tests that build or tamper with a batch by hand. */
export async function wireChanges(db: Pool) {
  const c = await db.connect();
  try {
    await installNorm(c);
    const r = await c.query(
      `SELECT "seq"::int seq, "table", "op", "rowId", "tenantId",
              pg_temp.sync_encode("oldRow", quote_ident("table")) AS "oldRow", pg_temp.sync_encode("newRow", quote_ident("table")) AS "newRow", "meta"
         FROM "SyncChange" ORDER BY "seq"`,
    );
    return r.rows;
  } finally {
    c.release();
  }
}
