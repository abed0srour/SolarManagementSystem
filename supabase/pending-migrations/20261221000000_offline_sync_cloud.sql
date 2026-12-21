-- ============================================================
-- Offline sync: CLOUD side. NOT YET PROMOTED.
--
-- This file sits in supabase/pending-migrations on purpose:
--   * CI runs `supabase db push` on supabase/migrations (main -> production);
--   * the desktop app applies every file in supabase/migrations to its own database.
-- Neither reads this folder. Apply it by hand to STAGING first.
--
-- Safe to run more than once. It only adds objects: no existing table, column or row changes.
-- The matching sources are desktop/sql/001 (SyncAppliedBatch, SyncConflict), 003 (SyncFeed),
-- 004 (trigger list) and 005 (SyncNumberGrant).
--
-- Desktop-only tables are deliberately absent: SyncChange, SyncState, SyncPullDeferred,
-- NumberLease and DeviceCredential (created on the PC by desktop/sql/001 and 006).
-- ============================================================

-- Installing a trigger needs a brief lock on each table. Give up rather than queue behind a long
-- transaction and stall the website; run it again at a quiet moment.
SET lock_timeout = '5s';

-- Batches already applied. The id is what makes a resend a no-op.
CREATE TABLE IF NOT EXISTS public."SyncAppliedBatch" (
  "id"                text PRIMARY KEY,
  "deviceId"          text        NOT NULL,
  "tenantId"          text        NOT NULL,
  "changeCount"       integer     NOT NULL,
  "schemaFingerprint" text        NOT NULL,
  "appliedAt"         timestamptz NOT NULL DEFAULT now()
);

-- A change the cloud refused to apply.
CREATE TABLE IF NOT EXISTS public."SyncConflict" (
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
CREATE INDEX IF NOT EXISTS "SyncConflict_batch_idx" ON public."SyncConflict" ("batchId");

-- Blocks of document numbers handed to a desktop. The unique key makes a retried request return
-- the same block.
CREATE TABLE IF NOT EXISTS public."SyncNumberGrant" (
  "id"         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenantId"   text        NOT NULL,
  "requestId"  text        NOT NULL,
  "entity"     text        NOT NULL,
  "deviceId"   text        NOT NULL,
  "rangeStart" integer     NOT NULL,
  "rangeEnd"   integer     NOT NULL,
  "grantedAt"  timestamptz NOT NULL DEFAULT now(),
  CHECK ("rangeEnd" >= "rangeStart"),
  UNIQUE ("tenantId", "requestId", "entity")
);
CREATE INDEX IF NOT EXISTS "SyncNumberGrant_tenant_entity_idx" ON public."SyncNumberGrant" ("tenantId", "entity", "rangeStart");

-- Every row change in a synced table, written inside the writing transaction. The desktop pulls it.
CREATE TABLE IF NOT EXISTS public."SyncFeed" (
  "seq"       bigserial PRIMARY KEY,
  "txid"      bigint      NOT NULL,
  "table"     text        NOT NULL,
  "op"        text        NOT NULL CHECK ("op" IN ('INSERT', 'UPDATE', 'DELETE')),
  "rowId"     text        NOT NULL,
  "tenantId"  text,
  "origin"    text,
  "newRow"    jsonb,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "SyncFeed_tenant_txid_seq_idx" ON public."SyncFeed" ("tenantId", "txid", "seq");

-- Supabase exposes `public` through its REST API. These tables hold row copies from every store,
-- so no browser role may touch them. The API connects as the table owner, which RLS does not limit.
ALTER TABLE public."SyncAppliedBatch" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SyncConflict"     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SyncNumberGrant"  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SyncFeed"         ENABLE ROW LEVEL SECURITY;

-- SECURITY DEFINER: a write made by any role (signup trigger, dashboard, REST) must still reach the
-- feed, and must not fail because that role has no rights on SyncFeed.
CREATE OR REPLACE FUNCTION public.sync_feed_capture() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN v_row := to_jsonb(OLD); ELSE v_row := to_jsonb(NEW); END IF;
  -- Device-local settings are never synced either way.
  IF TG_TABLE_NAME = 'Setting' AND v_row ->> 'key' ~ '^(desktop|backup)\.' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND to_jsonb(OLD) = v_row THEN
    RETURN NULL;
  END IF;
  INSERT INTO "SyncFeed" ("txid", "table", "op", "rowId", "tenantId", "origin", "newRow")
  VALUES (
    txid_current(), TG_TABLE_NAME, TG_OP, v_row ->> 'id',
    CASE WHEN TG_TABLE_NAME = 'Tenant' THEN v_row ->> 'id' ELSE v_row ->> 'tenantId' END,
    NULLIF(current_setting('sync.origin', true), ''),
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE v_row END
  );
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION public.sync_feed_install_triggers(p_tables text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY p_tables LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS sync_feed_trg ON public.%I', t);
    EXECUTE format(
      'CREATE TRIGGER sync_feed_trg AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.sync_feed_capture()',
      t
    );
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION public.sync_feed_capture() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sync_feed_install_triggers(text[]) FROM PUBLIC;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public."SyncAppliedBatch", public."SyncConflict", public."SyncNumberGrant", public."SyncFeed" FROM %I', r);
      EXECUTE format('REVOKE ALL ON SEQUENCE public."SyncFeed_seq_seq" FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.sync_feed_capture(), public.sync_feed_install_triggers(text[]) FROM %I', r);
    END IF;
  END LOOP;
END
$$;

-- Same list as desktop/sql/004_cloud_feed_triggers.sql (generated from sync-tables.ts).
SELECT public.sync_feed_install_triggers(ARRAY[
  'Attachment', 'AttendanceEntry', 'AttributeDefinition', 'AuditLog', 'Category', 'Client', 'ClientAddress',
  'CompatibilityLink', 'EnergyReading', 'Expense', 'GoodsReceipt', 'Installation', 'Invoice', 'InvoiceItem',
  'MaintenanceContract', 'NumberSequence', 'Payment', 'PaymentSchedule', 'PriceHistory', 'Product',
  'ProductAttribute', 'ProductUnit', 'ProductUnitEvent', 'PurchaseOrder', 'PurchaseOrderItem', 'Quotation',
  'QuotationItem', 'Refund', 'ReturnItem', 'SalesOrder', 'SalesOrderItem', 'ServiceJob', 'Setting',
  'StockLevel', 'StockMovement', 'SubCategory', 'Supplier', 'SupplierProduct', 'SupplierReturn', 'Tenant',
  'User', 'Warehouse', 'WarrantyClaim', 'Worker'
]);

RESET lock_timeout;
