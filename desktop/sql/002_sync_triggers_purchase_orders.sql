-- Phase 0 scope: everything a purchase-order create / receive / edit / pay writes.
-- Found by reading PurchaseOrdersService.receive, StockService.adjustStock and
-- applyWeightedAverageCost: Product (weighted-average costPrice) and PriceHistory
-- are written on receipt too, so they must be captured or the cloud diverges.
-- Phase 1 replaces this list with every table, generated from the schema.
SELECT sync_install_triggers(ARRAY[
  'PurchaseOrder',
  'PurchaseOrderItem',
  'GoodsReceipt',
  'Payment',
  'StockLevel',
  'StockMovement',
  'ProductUnit',
  'ProductUnitEvent',
  'Product',
  'PriceHistory',
  'AuditLog'
]);
