-- Day close: what was counted in the drawer, and cash put in or taken out that
-- is no sale, expense or refund. Optional; nothing else depends on it.
--
-- Adds only. Safe to run again.

CREATE TABLE IF NOT EXISTS "CashClose" (
  -- 'close-<tenant>-<day>': one per store per day, on the website or a desktop.
  "id"          TEXT NOT NULL,
  "tenantId"    TEXT NOT NULL,
  -- The store's calendar day, YYYY-MM-DD.
  "day"         TEXT NOT NULL,
  "openingCash" DECIMAL(12,2) NOT NULL,
  -- What the day before left behind; empty for the first close.
  "carriedCash" DECIMAL(12,2),
  -- The day's cash movements as they stood when it was closed.
  "cashIn"      DECIMAL(12,2) NOT NULL DEFAULT 0,
  "cashOut"     DECIMAL(12,2) NOT NULL DEFAULT 0,
  "countedCash" DECIMAL(12,2) NOT NULL,
  "note"        TEXT,
  "createdById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CashClose_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashClose_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "CashClose_tenantId_day_idx" ON "CashClose"("tenantId", "day");

CREATE TABLE IF NOT EXISTS "CashMovement" (
  "id"          TEXT NOT NULL,
  "tenantId"    TEXT NOT NULL,
  -- Positive was put in the drawer, negative was taken out.
  "amount"      DECIMAL(12,2) NOT NULL,
  "note"        TEXT,
  "movedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deletedAt"   TIMESTAMP(3),
  CONSTRAINT "CashMovement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CashMovement_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "CashMovement_tenantId_movedAt_idx" ON "CashMovement"("tenantId", "movedAt");

-- The same isolation every store table has.
ALTER TABLE "CashClose" ALTER COLUMN "tenantId" SET DEFAULT public.jwt_tenant_id();
ALTER TABLE "CashClose" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant isolation" ON "CashClose";
CREATE POLICY "tenant isolation" ON "CashClose" FOR ALL TO authenticated
  USING (public.is_super_admin() OR "tenantId" = public.jwt_tenant_id())
  WITH CHECK (public.is_super_admin() OR "tenantId" = public.jwt_tenant_id());

ALTER TABLE "CashMovement" ALTER COLUMN "tenantId" SET DEFAULT public.jwt_tenant_id();
ALTER TABLE "CashMovement" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant isolation" ON "CashMovement";
CREATE POLICY "tenant isolation" ON "CashMovement" FOR ALL TO authenticated
  USING (public.is_super_admin() OR "tenantId" = public.jwt_tenant_id())
  WITH CHECK (public.is_super_admin() OR "tenantId" = public.jwt_tenant_id());

-- Where the website records changes for the desktop to pull.
DO $$
BEGIN
  IF to_regprocedure('public.sync_feed_install_triggers(text[])') IS NOT NULL THEN
    PERFORM public.sync_feed_install_triggers(ARRAY['CashClose', 'CashMovement']);
  END IF;
END $$;
