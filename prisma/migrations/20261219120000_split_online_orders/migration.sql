-- Split online orders out of the shared POS Order table into their own domain.
-- Order/OrderItem stay offline-only; OnlineOrder/OnlineOrderItem own the
-- brand storefront. Physical stock (ShopProduct/Batch) stays shared.

-- CreateEnum
CREATE TYPE "OnlineOrderStatus" AS ENUM ('pending', 'confirmed', 'packed', 'out_for_delivery', 'delivered', 'cancelled');

-- CreateEnum
CREATE TYPE "OnlinePaymentMethod" AS ENUM ('cod', 'upi');

-- CreateTable
CREATE TABLE "OnlineOrder" (
    "id" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "onlineUserId" TEXT NOT NULL,
    "handledByUserId" TEXT,
    "status" "OnlineOrderStatus" NOT NULL DEFAULT 'pending',
    "fulfilment" "Fulfilment" NOT NULL,
    "deliveryAddress" TEXT,
    "deliveryPhone" TEXT,
    "notes" TEXT,
    "subtotal" DECIMAL(12,2) NOT NULL,
    "deliveryFee" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL,
    "paymentMethod" "OnlinePaymentMethod" NOT NULL,
    "orderDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "idempotencyKey" TEXT,
    "idempotencyFingerprint" TEXT,

    CONSTRAINT "OnlineOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnlineOrderItem" (
    "id" TEXT NOT NULL,
    "onlineOrderId" TEXT NOT NULL,
    "masterProductId" TEXT,
    "shopProductId" TEXT,
    "shopProductBatchId" TEXT,
    "batchAllocations" JSONB,
    "name" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "isLoose" BOOLEAN NOT NULL DEFAULT false,
    "quantity" DECIMAL(12,3),
    "weight" DECIMAL(12,3),
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "lineTotal" DECIMAL(12,2) NOT NULL,
    "costPrice" DECIMAL(12,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "OnlineOrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OnlineOrder_orderNumber_key" ON "OnlineOrder"("orderNumber");

-- CreateIndex
CREATE INDEX "OnlineOrder_shopId_idx" ON "OnlineOrder"("shopId");

-- CreateIndex
CREATE INDEX "OnlineOrder_shopId_status_idx" ON "OnlineOrder"("shopId", "status");

-- CreateIndex
CREATE INDEX "OnlineOrder_onlineUserId_idx" ON "OnlineOrder"("onlineUserId");

-- CreateIndex
CREATE INDEX "OnlineOrder_handledByUserId_idx" ON "OnlineOrder"("handledByUserId");

-- CreateIndex
CREATE INDEX "OnlineOrder_status_idx" ON "OnlineOrder"("status");

-- CreateIndex
CREATE INDEX "OnlineOrder_orderDate_idx" ON "OnlineOrder"("orderDate");

-- CreateIndex
CREATE INDEX "OnlineOrder_deletedAt_idx" ON "OnlineOrder"("deletedAt");

-- CreateIndex
CREATE INDEX "OnlineOrderItem_onlineOrderId_idx" ON "OnlineOrderItem"("onlineOrderId");

-- CreateIndex
CREATE INDEX "OnlineOrderItem_masterProductId_idx" ON "OnlineOrderItem"("masterProductId");

-- CreateIndex
CREATE INDEX "OnlineOrderItem_shopProductId_idx" ON "OnlineOrderItem"("shopProductId");

-- AddForeignKey
ALTER TABLE "OnlineOrder" ADD CONSTRAINT "OnlineOrder_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineOrder" ADD CONSTRAINT "OnlineOrder_onlineUserId_fkey" FOREIGN KEY ("onlineUserId") REFERENCES "OnlineUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineOrder" ADD CONSTRAINT "OnlineOrder_handledByUserId_fkey" FOREIGN KEY ("handledByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineOrderItem" ADD CONSTRAINT "OnlineOrderItem_onlineOrderId_fkey" FOREIGN KEY ("onlineOrderId") REFERENCES "OnlineOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineOrderItem" ADD CONSTRAINT "OnlineOrderItem_masterProductId_fkey" FOREIGN KEY ("masterProductId") REFERENCES "MasterProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineOrderItem" ADD CONSTRAINT "OnlineOrderItem_shopProductId_fkey" FOREIGN KEY ("shopProductId") REFERENCES "ShopProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineOrderItem" ADD CONSTRAINT "OnlineOrderItem_shopProductBatchId_fkey" FOREIGN KEY ("shopProductBatchId") REFERENCES "ShopProductBatch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: legacy anonymous storefront orders need an owner row (checkout now
-- always requires an OnlineUser account).
INSERT INTO "OnlineUser" ("id", "name", "phone", "email", "passwordHash", "createdAt", "updatedAt")
VALUES ('legacy-online-customer', 'Legacy online customer', '0000000000', 'legacy@online.invalid', '', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

-- Backfill: every existing online Order becomes an OnlineOrder with the same id
-- so item rows and external references stay intact.
INSERT INTO "OnlineOrder" (
    "id", "orderNumber", "shopId", "onlineUserId", "handledByUserId", "status",
    "fulfilment", "deliveryAddress", "deliveryPhone", "notes", "subtotal",
    "deliveryFee", "total", "paymentMethod", "orderDate", "createdAt",
    "updatedAt", "deletedAt", "idempotencyKey", "idempotencyFingerprint"
)
SELECT
    o."id",
    o."orderNumber",
    o."shopId",
    COALESCE(o."onlineUserId", 'legacy-online-customer'),
    o."handledByUserId",
    CASE o."status"::text
        WHEN 'completed' THEN 'delivered'::"OnlineOrderStatus"
        WHEN 'pending' THEN 'pending'::"OnlineOrderStatus"
        WHEN 'confirmed' THEN 'confirmed'::"OnlineOrderStatus"
        WHEN 'packed' THEN 'packed'::"OnlineOrderStatus"
        WHEN 'out_for_delivery' THEN 'out_for_delivery'::"OnlineOrderStatus"
        WHEN 'delivered' THEN 'delivered'::"OnlineOrderStatus"
        WHEN 'cancelled' THEN 'cancelled'::"OnlineOrderStatus"
        ELSE 'delivered'::"OnlineOrderStatus"
    END,
    COALESCE(o."fulfilment", 'pickup'),
    o."deliveryAddress",
    o."deliveryPhone",
    o."notes",
    o."total" + COALESCE(o."discount", 0),
    0,
    o."total",
    CASE WHEN o."paymentMethod"::text = 'upi' THEN 'upi'::"OnlinePaymentMethod" ELSE 'cod'::"OnlinePaymentMethod" END,
    o."orderDate",
    o."createdAt",
    o."updatedAt",
    o."deletedAt",
    NULL,
    NULL
FROM "Order" o
WHERE o."channel" = 'online'
ON CONFLICT ("id") DO NOTHING;

-- Backfill: item rows, keeping the same ids.
INSERT INTO "OnlineOrderItem" (
    "id", "onlineOrderId", "masterProductId", "shopProductId",
    "shopProductBatchId", "batchAllocations", "name", "unit", "isLoose",
    "quantity", "weight", "unitPrice", "lineTotal", "costPrice",
    "createdAt", "updatedAt", "deletedAt"
)
SELECT
    oi."id",
    oi."orderId",
    sp."masterProductId",
    oi."shopProductId",
    oi."shopProductBatchId",
    oi."batchAllocations",
    oi."name",
    oi."unit",
    (oi."weight" IS NOT NULL),
    oi."quantity",
    oi."weight",
    oi."price",
    oi."lineTotal",
    oi."costPrice",
    oi."createdAt",
    oi."updatedAt",
    oi."deletedAt"
FROM "OrderItem" oi
JOIN "Order" o ON o."id" = oi."orderId" AND o."channel" = 'online'
LEFT JOIN "ShopProduct" sp ON sp."id" = oi."shopProductId"
ON CONFLICT ("id") DO NOTHING;

-- Verify preservation before deleting anything. The migration aborts on drift.
DO $$
DECLARE
  src_count int;
  dst_count int;
  src_total numeric;
  dst_total numeric;
  src_items int;
  dst_items int;
BEGIN
  SELECT count(*), COALESCE(sum("total"), 0) INTO src_count, src_total FROM "Order" WHERE "channel" = 'online';
  SELECT count(*), COALESCE(sum("total"), 0) INTO dst_count, dst_total FROM "OnlineOrder";
  IF src_count <> dst_count OR src_total <> dst_total THEN
    RAISE EXCEPTION 'online order migration mismatch: orders %/% total %/%', src_count, dst_count, src_total, dst_total;
  END IF;
  SELECT count(*) INTO src_items FROM "OrderItem" WHERE "orderId" IN (SELECT "id" FROM "Order" WHERE "channel" = 'online');
  SELECT count(*) INTO dst_items FROM "OnlineOrderItem";
  IF src_items <> dst_items THEN
    RAISE EXCEPTION 'online item migration mismatch: %/%', src_items, dst_items;
  END IF;
END $$;

-- Remove the migrated rows from the offline tables.
UPDATE "LedgerEntry" SET "orderId" = NULL
WHERE "orderId" IN (SELECT "id" FROM "Order" WHERE "channel" = 'online');

DELETE FROM "OrderItem"
WHERE "orderId" IN (SELECT "id" FROM "Order" WHERE "channel" = 'online');

DELETE FROM "Order" WHERE "channel" = 'online';

-- Recompute POS customer aggregates from the remaining offline orders only.
WITH agg AS (
  SELECT "customerId", count(*) AS cnt, sum("total") AS spent,
         min("orderDate") AS first_order, max("orderDate") AS last_order
  FROM "Order"
  WHERE "customerId" IS NOT NULL AND "deletedAt" IS NULL
  GROUP BY "customerId"
)
UPDATE "Customer" c
SET "totalOrders" = agg.cnt,
    "totalSpent" = agg.spent,
    "firstOrderAt" = agg.first_order,
    "lastOrderAt" = agg.last_order
FROM agg
WHERE c."id" = agg."customerId";

UPDATE "Customer" c
SET "totalOrders" = 0, "totalSpent" = 0, "firstOrderAt" = NULL, "lastOrderAt" = NULL
WHERE NOT EXISTS (
  SELECT 1 FROM "Order" o WHERE o."customerId" = c."id" AND o."deletedAt" IS NULL
);

-- Keep the web invoice sequence above every migrated WEB- number.
UPDATE "OnlineOrderSeq"
SET "lastNo" = GREATEST(
      "lastNo",
      COALESCE((
        SELECT max(substring("orderNumber" from '^WEB-[0-9]{8}-([0-9]+)$')::int)
        FROM "OnlineOrder"
      ), 0)
    ),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "id" = 'main';

-- Idempotency is brand-wide now (Prisma cannot express a partial unique index).
CREATE UNIQUE INDEX "OnlineOrder_idempotencyKey_key"
ON "OnlineOrder" ("idempotencyKey")
WHERE "idempotencyKey" IS NOT NULL;

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_handledByUserId_fkey";

-- DropForeignKey
ALTER TABLE "Order" DROP CONSTRAINT "Order_onlineUserId_fkey";

-- DropIndex
DROP INDEX "Order_handledByUserId_idx";

-- DropIndex
DROP INDEX "Order_onlineUserId_idx";

-- AlterTable
ALTER TABLE "Order" DROP COLUMN "handledByUserId",
DROP COLUMN "onlineUserId";
