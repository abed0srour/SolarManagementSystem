-- Bundle orders that took less stock than they should have. READ ONLY.
--
-- Before the bundle-quantity fix, confirming an order deducted each bundle part
-- once, however many bundles were sold. This compares what each order's lines
-- add up to with what its stock movements actually took out.
--
-- Run ONE query at a time (the Supabase SQL editor only shows the last result).
-- A stock count or manual adjustment made since may already have corrected a
-- product, so check the shelf before changing any quantity.
-- Cancelled and pending orders are left out: they hold no stock.


-- QUERY 1: one row per order and product -------------------------------------
WITH bundle_orders AS (
  SELECT so.id, so."tenantId", so.number, so.status, so."orderDate", so."warehouseId"
    FROM "SalesOrder" so
   WHERE so.status NOT IN ('PENDING', 'CANCELLED')
     AND EXISTS (SELECT 1 FROM "SalesOrderItem" i
                  WHERE i."salesOrderId" = so.id AND i."parentItemId" IS NOT NULL)
),
expected AS (
  SELECT o.id AS order_id, i."productId" AS product_id,
         SUM(ROUND(i.quantity * COALESCE(parent.quantity, 1), 3)) AS quantity
    FROM bundle_orders o
    JOIN "SalesOrderItem" i ON i."salesOrderId" = o.id
    LEFT JOIN "SalesOrderItem" parent ON parent.id = i."parentItemId"
    JOIN "Product" p ON p.id = i."productId"
   WHERE NOT i."isComposite" AND NOT p."isService"
   GROUP BY o.id, i."productId"
),
taken AS (
  SELECT m."refId" AS order_id, m."productId" AS product_id,
         SUM(CASE WHEN m.type = 'OUT' THEN m.quantity ELSE -m.quantity END) AS quantity
    FROM "StockMovement" m
    JOIN bundle_orders o ON o.id = m."refId"
   WHERE m."refType" = 'SalesOrder'
   GROUP BY m."refId", m."productId"
)
SELECT t.name AS store, o.number AS order_number, o."orderDate"::date AS order_date, o.status,
       w.name AS warehouse, p.sku, p.name AS product,
       e.quantity AS should_have_taken,
       COALESCE(k.quantity, 0) AS actually_took,
       e.quantity - COALESCE(k.quantity, 0) AS missing
  FROM expected e
  JOIN bundle_orders o ON o.id = e.order_id
  JOIN "Tenant" t ON t.id = o."tenantId"
  JOIN "Warehouse" w ON w.id = o."warehouseId"
  JOIN "Product" p ON p.id = e.product_id
  LEFT JOIN taken k ON k.order_id = e.order_id AND k.product_id = e.product_id
 WHERE e.quantity - COALESCE(k.quantity, 0) > 0
 ORDER BY store, order_date, order_number, product;


-- QUERY 2: total per product and warehouse, for the recount ------------------
WITH bundle_orders AS (
  SELECT so.id, so."tenantId", so."warehouseId"
    FROM "SalesOrder" so
   WHERE so.status NOT IN ('PENDING', 'CANCELLED')
     AND EXISTS (SELECT 1 FROM "SalesOrderItem" i
                  WHERE i."salesOrderId" = so.id AND i."parentItemId" IS NOT NULL)
),
expected AS (
  SELECT o.id AS order_id, i."productId" AS product_id,
         SUM(ROUND(i.quantity * COALESCE(parent.quantity, 1), 3)) AS quantity
    FROM bundle_orders o
    JOIN "SalesOrderItem" i ON i."salesOrderId" = o.id
    LEFT JOIN "SalesOrderItem" parent ON parent.id = i."parentItemId"
    JOIN "Product" p ON p.id = i."productId"
   WHERE NOT i."isComposite" AND NOT p."isService"
   GROUP BY o.id, i."productId"
),
taken AS (
  SELECT m."refId" AS order_id, m."productId" AS product_id,
         SUM(CASE WHEN m.type = 'OUT' THEN m.quantity ELSE -m.quantity END) AS quantity
    FROM "StockMovement" m
    JOIN bundle_orders o ON o.id = m."refId"
   WHERE m."refType" = 'SalesOrder'
   GROUP BY m."refId", m."productId"
),
short AS (
  SELECT o."tenantId", o."warehouseId", e.product_id,
         e.quantity - COALESCE(k.quantity, 0) AS missing
    FROM expected e
    JOIN bundle_orders o ON o.id = e.order_id
    LEFT JOIN taken k ON k.order_id = e.order_id AND k.product_id = e.product_id
   WHERE e.quantity - COALESCE(k.quantity, 0) > 0
)
SELECT t.name AS store, w.name AS warehouse, p.sku, p.name AS product,
       COUNT(*) AS orders_affected,
       SUM(s.missing) AS total_missing,
       COALESCE(l.quantity, 0) AS stock_now,
       COALESCE(l.quantity, 0) - SUM(s.missing) AS stock_if_corrected
  FROM short s
  JOIN "Tenant" t ON t.id = s."tenantId"
  JOIN "Warehouse" w ON w.id = s."warehouseId"
  JOIN "Product" p ON p.id = s.product_id
  LEFT JOIN "StockLevel" l ON l."productId" = s.product_id AND l."warehouseId" = s."warehouseId"
 GROUP BY t.name, w.name, p.sku, p.name, l.quantity
 ORDER BY store, warehouse, total_missing DESC;
