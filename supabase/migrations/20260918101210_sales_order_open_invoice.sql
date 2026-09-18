-- Open invoices: a sales order kept as a running tab.
--
-- A counter sale is often not one priced decision. The customer takes a roll
-- of cable, comes back for connectors, changes their mind about the inverter,
-- and only at the end is there a bill. Until now that had to be held as a
-- PENDING order and re-edited, which works but is indistinguishable in the
-- list from an order somebody simply forgot to confirm — and those two need
-- opposite things done to them.
--
-- The flag is the only difference. An open invoice is an ordinary PENDING
-- order: the same table, the same items, the same totals, recomputed on every
-- edit, so the list and every report see the current state with no separate
-- draft to reconcile. Confirming closes the tab the same way it closes any
-- order — stock moves, the invoice is raised, editing stops.
--
-- It stays true after confirmation, as a record of how the order was raised.
-- "Still open" is therefore `isOpenInvoice AND status = 'PENDING'`, never the
-- column on its own.
--
-- Nullability and defaults here mirror schema.prisma exactly. A column that is
-- optional in the schema and NOT NULL here (or the reverse) makes the
-- generated client refuse rows the database happily holds.

ALTER TABLE "SalesOrder"
  ADD COLUMN IF NOT EXISTS "isOpenInvoice" BOOLEAN NOT NULL DEFAULT false;

-- The open tabs are read as a set ("what is still running at this counter"),
-- and they are a handful of rows beside the whole order history.
CREATE INDEX IF NOT EXISTS "SalesOrder_isOpenInvoice_status_idx"
  ON "SalesOrder" ("isOpenInvoice", "status");

-- Date-range filtering on the sales history reads this column on every page.
CREATE INDEX IF NOT EXISTS "SalesOrder_orderDate_idx"
  ON "SalesOrder" ("orderDate");
