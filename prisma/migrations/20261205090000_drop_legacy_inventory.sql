-- Deferred destructive half of 20261202090000_single_inventory_path.
-- That migration converted every live legacy row to MasterProduct/ShopProduct
-- and backfilled OrderItem, and all legacy consumers were removed with the
-- /api/products and /api/transfers routes. Drop the now-unused legacy schema.
-- Safe to re-run: every statement is guarded by IF EXISTS.

-- FKs from surviving tables into the legacy tables must go first.
ALTER TABLE "OrderItem" DROP CONSTRAINT IF EXISTS "OrderItem_productId_fkey";
ALTER TABLE "OrderItem" DROP CONSTRAINT IF EXISTS "OrderItem_batchId_fkey";

-- Legacy-only indexes on the surviving OrderItem table.
DROP INDEX IF EXISTS "OrderItem_productId_idx";
DROP INDEX IF EXISTS "OrderItem_batchId_idx";

-- Children before parents so no FK blocks a drop (no CASCADE: nothing else depends on them).
DROP TABLE IF EXISTS "StockTransferItem";
DROP TABLE IF EXISTS "StockTransfer";
DROP TABLE IF EXISTS "ProductBatch";
DROP TABLE IF EXISTS "Product";

-- Legacy OrderItem columns (their indexes were removed above).
ALTER TABLE "OrderItem"
  DROP COLUMN IF EXISTS "productId",
  DROP COLUMN IF EXISTS "batchId";

-- Only StockTransfer.status used this enum.
DROP TYPE IF EXISTS "TransferStatus";
