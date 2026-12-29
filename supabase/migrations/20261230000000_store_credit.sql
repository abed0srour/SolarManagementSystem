-- Store credit: a history behind each client's balance, and what a refund
-- actually gave back.
--
-- Adds only; no existing amount changes. Safe to run again.

-- A refund that hands part back as cash and part as store credit.
ALTER TYPE "RefundMethod" ADD VALUE IF NOT EXISTS 'SPLIT';

DO $$
BEGIN
  CREATE TYPE "StoreCreditSource" AS ENUM ('OPENING', 'DEPOSIT', 'OVERPAYMENT', 'PAYMENT', 'REFUND', 'PAYOUT', 'REVERSAL');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Money that is a client's credit rather than the settling of a bill.
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "toCredit" BOOLEAN NOT NULL DEFAULT false;

-- Set when a refund is completed. A refund completed before this column existed
-- leaves it empty, and the reports work its cash out as they did.
ALTER TABLE "Refund" ADD COLUMN IF NOT EXISTS "completedAt" TIMESTAMP(3);
ALTER TABLE "Refund" ADD COLUMN IF NOT EXISTS "cashAmount" DECIMAL(12,2) NOT NULL DEFAULT 0;
ALTER TABLE "Refund" ADD COLUMN IF NOT EXISTS "creditAmount" DECIMAL(12,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "StoreCreditEntry" (
  "id"           TEXT NOT NULL,
  "tenantId"     TEXT NOT NULL,
  "clientId"     TEXT NOT NULL,
  -- Positive adds to the client's credit, negative takes from it.
  "amount"       DECIMAL(12,2) NOT NULL,
  "source"       "StoreCreditSource" NOT NULL,
  -- Loose references, like StockMovement.refId: the history outlives them.
  "paymentId"    TEXT,
  "refundId"     TEXT,
  "salesOrderId" TEXT,
  "note"         TEXT,
  "createdById"  TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StoreCreditEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "StoreCreditEntry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "StoreCreditEntry_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "StoreCreditEntry_tenantId_idx" ON "StoreCreditEntry"("tenantId");
CREATE INDEX IF NOT EXISTS "StoreCreditEntry_clientId_createdAt_idx" ON "StoreCreditEntry"("clientId", "createdAt");

-- The same isolation every store table has.
ALTER TABLE "StoreCreditEntry" ALTER COLUMN "tenantId" SET DEFAULT public.jwt_tenant_id();
ALTER TABLE "StoreCreditEntry" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant isolation" ON "StoreCreditEntry";
CREATE POLICY "tenant isolation" ON "StoreCreditEntry" FOR ALL TO authenticated
  USING (public.is_super_admin() OR "tenantId" = public.jwt_tenant_id())
  WITH CHECK (public.is_super_admin() OR "tenantId" = public.jwt_tenant_id());

DROP TRIGGER IF EXISTS same_store ON "StoreCreditEntry";
CREATE TRIGGER same_store AFTER INSERT OR UPDATE OF "clientId", "tenantId" ON "StoreCreditEntry"
  FOR EACH ROW EXECUTE FUNCTION public.enforce_same_store('clientId', 'Client');

-- A balance that was there before the history gets one line saying so. The id is
-- made from the client's, so the website and a desktop copy write the same row.
INSERT INTO "StoreCreditEntry" ("id", "tenantId", "clientId", "amount", "source", "note")
SELECT 'opening-' || c."id", c."tenantId", c."id", c."storeCredit", 'OPENING', 'Balance when the history began'
  FROM "Client" c
 WHERE c."storeCredit" <> 0
ON CONFLICT ("id") DO NOTHING;

-- Where the website records changes for the desktop to pull.
DO $$
BEGIN
  IF to_regprocedure('public.sync_feed_install_triggers(text[])') IS NOT NULL THEN
    PERFORM public.sync_feed_install_triggers(ARRAY['StoreCreditEntry']);
  END IF;
END $$;
