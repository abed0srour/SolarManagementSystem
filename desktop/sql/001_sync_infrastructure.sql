-- Offline sync infrastructure (Phase 0). LOCAL / DEV ONLY.
--
-- Deliberately NOT in supabase/migrations: `supabase db push` would carry it to
-- production. The cloud side gets SyncAppliedBatch / SyncConflict only when we
-- decide to promote it. These tables are also kept out of schema.prisma so the
-- website's generated client and tenant scoping are untouched.

-- Ordered log of every row change made on this database. One local transaction
-- shares one txid, and one txid becomes one batch.
CREATE TABLE IF NOT EXISTS "SyncChange" (
  "seq"       bigserial PRIMARY KEY,
  "txid"      bigint      NOT NULL,
  "table"     text        NOT NULL,
  "op"        text        NOT NULL CHECK ("op" IN ('INSERT', 'UPDATE', 'DELETE')),
  "rowId"     text        NOT NULL,
  "tenantId"  text,
  "oldRow"    jsonb,
  "newRow"    jsonb,
  "status"    text        NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING', 'SENT', 'PARKED')),
  "error"     text,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE "SyncChange" ADD COLUMN IF NOT EXISTS "meta" jsonb;
CREATE INDEX IF NOT EXISTS "SyncChange_status_seq_idx" ON "SyncChange" ("status", "seq");

-- Cloud side: batches already applied. The id is what makes a resend a no-op.
CREATE TABLE IF NOT EXISTS "SyncAppliedBatch" (
  "id"                text PRIMARY KEY,
  "deviceId"          text        NOT NULL,
  "tenantId"          text        NOT NULL,
  "changeCount"       integer     NOT NULL,
  "schemaFingerprint" text        NOT NULL,
  "appliedAt"         timestamptz NOT NULL DEFAULT now()
);

-- Key/value state: device id, pull cursor, last fingerprint.
CREATE TABLE IF NOT EXISTS "SyncState" (
  "key"       text PRIMARY KEY,
  "value"     text        NOT NULL,
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

-- A change the cloud refused to apply. Nothing is overwritten; the row waits here.
CREATE TABLE IF NOT EXISTS "SyncConflict" (
  "id"         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "batchId"    text        NOT NULL,
  "changeSeq"  bigint      NOT NULL,
  "tenantId"   text        NOT NULL,
  "table"      text        NOT NULL,
  "rowId"      text        NOT NULL,
  "op"         text        NOT NULL,
  "reason"     text        NOT NULL,
  "detail"     text,
  "oldRow"     jsonb,
  "newRow"     jsonb,
  "cloudRow"   jsonb,
  "status"     text        NOT NULL DEFAULT 'OPEN' CHECK ("status" IN ('OPEN', 'RESOLVED')),
  "createdAt"  timestamptz NOT NULL DEFAULT now(),
  "resolvedAt" timestamptz
);
CREATE INDEX IF NOT EXISTS "SyncConflict_batch_idx" ON "SyncConflict" ("batchId");

-- Document-number blocks reserved while online. `prefix` is empty today and
-- exists so a per-device prefix (e.g. "D1-") can be added later without a
-- schema change.
CREATE TABLE IF NOT EXISTS "NumberLease" (
  "id"         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenantId"   text        NOT NULL,
  "entity"     text        NOT NULL,
  "prefix"     text        NOT NULL DEFAULT '',
  "rangeStart" integer     NOT NULL,
  "rangeEnd"   integer     NOT NULL,
  "nextValue"  integer     NOT NULL,
  "deviceId"   text        NOT NULL,
  "leasedAt"   timestamptz NOT NULL DEFAULT now(),
  CHECK ("rangeEnd" >= "rangeStart"),
  CHECK ("nextValue" BETWEEN "rangeStart" AND "rangeEnd" + 1),
  UNIQUE ("tenantId", "entity", "prefix", "rangeStart")
);

-- Row-level capture. Runs inside the writing transaction, so the log and the
-- data commit or vanish together (that is the crash-safety guarantee).
CREATE OR REPLACE FUNCTION sync_capture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_row jsonb;
  v_meta jsonb;
BEGIN
  -- Rows written by the sync agent itself (a pull) must not be logged again.
  IF current_setting('sync.applying', true) = 'on' THEN
    RETURN NULL;
  END IF;

  IF TG_OP <> 'INSERT' THEN v_old := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN v_new := to_jsonb(NEW); END IF;

  -- Settings that belong to this device (or to the cloud's own scheduler) never leave it.
  -- Keep in step with DEVICE_LOCAL_SETTING_KEY in backend/src/sync/core/sync-tables.ts (a test checks).
  IF TG_TABLE_NAME = 'Setting' AND COALESCE(v_new, v_old) ->> 'key' ~ '^(desktop|backup)\.' THEN
    RETURN NULL;
  END IF;
  -- An UPDATE that changed nothing (e.g. a row-lock touch) is not a change.
  IF TG_OP = 'UPDATE' AND v_old = v_new THEN
    RETURN NULL;
  END IF;

  -- A weighted-average cost change depends on how much stock was on hand when it
  -- was made. The cloud re-derives the cost from ITS stock, so record this one.
  IF TG_TABLE_NAME = 'Product' AND TG_OP = 'UPDATE'
     AND (v_old ->> 'costPrice')::numeric IS DISTINCT FROM (v_new ->> 'costPrice')::numeric THEN
    v_meta := jsonb_build_object('onHandBefore',
      (SELECT COALESCE(sum("quantity"), 0) FROM "StockLevel" WHERE "productId" = NEW."id")::text);
  END IF;

  v_row := COALESCE(v_new, v_old);
  INSERT INTO "SyncChange" ("txid", "table", "op", "rowId", "tenantId", "oldRow", "newRow", "meta")
  VALUES (txid_current(), TG_TABLE_NAME, TG_OP, v_row ->> 'id', v_row ->> 'tenantId', v_old, v_new, v_meta);
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION sync_install_triggers(p_tables text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY p_tables LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS sync_capture_trg ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER sync_capture_trg AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION sync_capture()',
      t
    );
  END LOOP;
END
$$;

-- Desktop side: cloud changes the pull could not apply yet because the local row has an unsent
-- change of its own (or a database rule refused it). Once nothing is pending for the row, the
-- CURRENT cloud row is fetched and applied instead of the stale feed entry.
CREATE TABLE IF NOT EXISTS "SyncPullDeferred" (
  "table"  text        NOT NULL,
  "rowId"  text        NOT NULL,
  "reason" text        NOT NULL,
  "error"  text,
  "since"  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("table", "rowId")
);
