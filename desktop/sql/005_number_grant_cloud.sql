-- STAGING ONLY. Not in supabase/migrations and never applied to production from here.
-- Cloud side of NumberLease: one row per block of document numbers handed to a desktop.
--
-- Why it exists: the desktop numbers documents offline from a block it reserved while online.
-- Reserving = one atomic UPDATE "NumberSequence" SET "nextNumber" = "nextNumber" + N, so the website
-- (which keeps incrementing by 1) can never hand out a number inside a block.
-- The (tenantId, requestId, entity) key makes a retried request return the SAME block instead of
-- reserving a second one, so a lost reply wastes nothing.
--
-- Named Sync* on purpose: it is excluded from the schema fingerprint and from change capture.
CREATE TABLE IF NOT EXISTS "SyncNumberGrant" (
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
CREATE INDEX IF NOT EXISTS "SyncNumberGrant_tenant_entity_idx" ON "SyncNumberGrant" ("tenantId", "entity", "rangeStart");
