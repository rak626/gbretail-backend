-- Online/offline channel split: brand-level online presence with its own
-- catalog price, settings and order sequence. Offline shops keep ShopProduct.

-- AlterEnum
ALTER TYPE "Role" ADD VALUE 'ONLINE_OWNER';
ALTER TYPE "Role" ADD VALUE 'ONLINE_STAFF';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "handledByUserId" TEXT;

-- CreateTable
CREATE TABLE "OnlineListing" (
    "id" TEXT NOT NULL,
    "masterProductId" TEXT NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT false,
    "price" DECIMAL(12,2),
    "ratePerKg" DECIMAL(12,2),
    "imageUrl" TEXT,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OnlineListing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnlineSetting" (
    "id" TEXT NOT NULL DEFAULT 'main',
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "defaultShopId" TEXT,
    "pickupEnabled" BOOLEAN NOT NULL DEFAULT true,
    "deliveryEnabled" BOOLEAN NOT NULL DEFAULT true,
    "codEnabled" BOOLEAN NOT NULL DEFAULT true,
    "upiEnabled" BOOLEAN NOT NULL DEFAULT true,
    "deliveryFee" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "freeDeliveryAbove" DECIMAL(12,2),
    "minOrderAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "onlineNote" TEXT,
    "avgPrepMinutes" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OnlineSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnlineOrderSeq" (
    "id" TEXT NOT NULL DEFAULT 'main',
    "lastNo" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OnlineOrderSeq_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OnlineListing_masterProductId_key" ON "OnlineListing"("masterProductId");

-- CreateIndex
CREATE INDEX "OnlineListing_isEnabled_idx" ON "OnlineListing"("isEnabled");

-- CreateIndex
CREATE UNIQUE INDEX "OnlineSetting_defaultShopId_key" ON "OnlineSetting"("defaultShopId");

-- CreateIndex
CREATE INDEX "Order_handledByUserId_idx" ON "Order"("handledByUserId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_handledByUserId_fkey" FOREIGN KEY ("handledByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineListing" ADD CONSTRAINT "OnlineListing_masterProductId_fkey" FOREIGN KEY ("masterProductId") REFERENCES "MasterProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineSetting" ADD CONSTRAINT "OnlineSetting_defaultShopId_fkey" FOREIGN KEY ("defaultShopId") REFERENCES "Shop"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: one brand online config, seeded from the first online-enabled shop
-- (falling back to the first active shop), keeping today's storefront behaviour.
INSERT INTO "OnlineSetting" (
    "id", "isEnabled", "defaultShopId", "pickupEnabled", "deliveryEnabled",
    "codEnabled", "upiEnabled", "deliveryFee", "freeDeliveryAbove",
    "minOrderAmount", "onlineNote", "avgPrepMinutes", "updatedAt"
)
SELECT
    'main',
    EXISTS (SELECT 1 FROM "Shop" WHERE "isOnlineEnabled" = true AND "deletedAt" IS NULL),
    s."id",
    s."pickupEnabled",
    s."deliveryEnabled",
    s."codEnabled",
    true,
    s."deliveryFee",
    s."freeDeliveryAbove",
    s."minOrderAmount",
    s."onlineNote",
    s."avgPrepMinutes",
    CURRENT_TIMESTAMP
FROM "Shop" s
WHERE s."deletedAt" IS NULL
ORDER BY s."isOnlineEnabled" DESC, s."code" ASC
LIMIT 1
ON CONFLICT ("id") DO NOTHING;

-- Backfill: every previously online ShopProduct becomes a brand listing. The
-- default shop's row wins when several shops listed the same master product.
INSERT INTO "OnlineListing" (
    "id", "masterProductId", "isEnabled", "price", "ratePerKg",
    "imageUrl", "description", "createdAt", "updatedAt"
)
SELECT
    'ol_' || src."shopProductId",
    src."masterProductId",
    src."isOnline",
    src."price",
    src."ratePerKg",
    NULL,
    NULL,
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT ON (sp."masterProductId")
        sp."id" AS "shopProductId",
        sp."masterProductId",
        sp."isOnline",
        COALESCE(sp."onlinePrice", sp."shopPrice", mp."basePrice") AS "price",
        CASE WHEN mp."is_loose"
             THEN COALESCE(sp."shopRatePerKg", mp."ratePerKg")
             ELSE NULL
        END AS "ratePerKg"
    FROM "ShopProduct" sp
    JOIN "MasterProduct" mp ON mp."id" = sp."masterProductId"
    WHERE sp."deletedAt" IS NULL
      AND (sp."isOnline" = true OR sp."onlinePrice" IS NOT NULL)
    ORDER BY
        sp."masterProductId",
        (sp."shopId" = (SELECT "defaultShopId" FROM "OnlineSetting" WHERE "id" = 'main')) DESC,
        sp."isOnline" DESC,
        sp."id"
) src
ON CONFLICT ("masterProductId") DO NOTHING;

-- Web invoices use their own sequence: WEB-YYYYMMDD-0001.
INSERT INTO "OnlineOrderSeq" ("id", "lastNo", "updatedAt")
VALUES ('main', 0, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
