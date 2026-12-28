-- Custom items: a line typed straight onto a sales order (name, cost, price)
-- for something that is not, and should not be, in the catalogue.
--
-- SalesOrderItem already allows a null product and carries a description; what
-- it lacked was somewhere to keep the cost, without which profit on the order
-- is overstated. Catalogue lines leave this null and take the product's cost.
ALTER TABLE "SalesOrderItem"
  ADD COLUMN IF NOT EXISTS "costPrice" DECIMAL(12,2);

-- A custom item can be refunded, so a returned line may have no product. It is
-- identified by its name, and keeps its cost for the profit reports.
ALTER TABLE "ReturnItem"
  ALTER COLUMN "productId" DROP NOT NULL;
ALTER TABLE "ReturnItem"
  ADD COLUMN IF NOT EXISTS "description" TEXT;
ALTER TABLE "ReturnItem"
  ADD COLUMN IF NOT EXISTS "costPrice" DECIMAL(12,2);
