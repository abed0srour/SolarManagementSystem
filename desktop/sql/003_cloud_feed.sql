-- Cloud change feed (Phase 1). CLOUD / STAGING ONLY. Not applied to the desktop database.
--
-- Deliberately NOT in supabase/migrations, same as 001: the production website is untouched until this
-- is reviewed, validated on staging and promoted by a migration of its own.
--
-- Every row change in a synced table is recorded here inside the writing transaction. The desktop reads it
-- ("pull") to learn what changed in the cloud. It is keyed by the writing transaction's id, not by a counter
-- alone, because a counter is handed out at insert time but becomes visible at commit time: reading "after
-- number N" can skip a transaction that took a lower number and committed later. The pull reads only
-- transactions older than every transaction still running, so nothing can appear behind its cursor.
CREATE TABLE IF NOT EXISTS "SyncFeed" (
  "seq"       bigserial PRIMARY KEY,
  "txid"      bigint      NOT NULL,
  "table"     text        NOT NULL,
  "op"        text        NOT NULL CHECK ("op" IN ('INSERT', 'UPDATE', 'DELETE')),
  "rowId"     text        NOT NULL,
  "tenantId"  text,
  -- Device whose push made this change (sync.origin), NULL for a change made on the website.
  "origin"    text,
  "newRow"    jsonb,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "SyncFeed_tenant_txid_seq_idx" ON "SyncFeed" ("tenantId", "txid", "seq");

CREATE OR REPLACE FUNCTION sync_feed_capture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_row jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN v_row := to_jsonb(OLD); ELSE v_row := to_jsonb(NEW); END IF;
  -- Same rule as sync_capture() in 001: device-local settings are never synced either way.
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

CREATE OR REPLACE FUNCTION sync_feed_install_triggers(p_tables text[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY p_tables LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS sync_feed_trg ON %I', t);
    EXECUTE format(
      'CREATE TRIGGER sync_feed_trg AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION sync_feed_capture()',
      t
    );
  END LOOP;
END
$$;
