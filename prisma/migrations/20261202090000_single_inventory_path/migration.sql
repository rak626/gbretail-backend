-- Single inventory path: MasterProduct -> ShopProduct (+ ShopProductBatch).
-- Additive schema + data backfill only. Legacy Product / ProductBatch rows are
-- converted, order history is backfilled to the remapped IDs. The destructive
-- part (dropping legacy columns/tables/enum) is deferred until the legacy routes
-- are removed; soft-deleted legacy rows are intentionally not migrated.

-- Loose-weight rates: global default on the master, per-shop override.
ALTER TABLE "MasterProduct" ADD COLUMN IF NOT EXISTS "ratePerKg" DECIMAL(12, 2);
ALTER TABLE "ShopProduct" ADD COLUMN IF NOT EXISTS "shopRatePerKg" DECIMAL(12, 2);

-- Low-stock alerts and per-user read state.
CREATE TABLE IF NOT EXISTS "StockAlert" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "shopProductId" TEXT NOT NULL,
    "nameSnapshot" TEXT NOT NULL,
    "stockQuantity" DECIMAL(12, 3) NOT NULL,
    "threshold" DECIMAL(12, 3) NOT NULL,
    "unit" TEXT NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StockAlert_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "StockAlert_shopId_createdAt_idx" ON "StockAlert"("shopId", "createdAt");
CREATE INDEX IF NOT EXISTS "StockAlert_shopProductId_resolvedAt_idx" ON "StockAlert"("shopProductId", "resolvedAt");

CREATE TABLE IF NOT EXISTS "StockAlertAcknowledgement" (
    "alertId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StockAlertAcknowledgement_pkey" PRIMARY KEY ("alertId", "userId")
);

CREATE INDEX IF NOT EXISTS "StockAlertAcknowledgement_userId_idx" ON "StockAlertAcknowledgement"("userId");

ALTER TABLE "StockAlert" ADD CONSTRAINT "StockAlert_shopId_fkey"
    FOREIGN KEY ("shopId") REFERENCES "Shop"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockAlert" ADD CONSTRAINT "StockAlert_shopProductId_fkey"
    FOREIGN KEY ("shopProductId") REFERENCES "ShopProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StockAlertAcknowledgement" ADD CONSTRAINT "StockAlertAcknowledgement_alertId_fkey"
    FOREIGN KEY ("alertId") REFERENCES "StockAlert"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockAlertAcknowledgement" ADD CONSTRAINT "StockAlertAcknowledgement_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One master row per distinct barcode, or per name + category when no barcode.
CREATE TEMP TABLE "_legacy_master_group" (
    "key" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "barcode" TEXT,
    "is_loose" BOOLEAN NOT NULL,
    "unit" TEXT NOT NULL,
    "basePrice" DECIMAL(12, 2),
    "imageUrl" TEXT,
    "preset_weights" DECIMAL(12, 3)[],
    "preset_prices" DECIMAL(12, 2)[],
    "ratePerKg" DECIMAL(12, 2)
);

INSERT INTO "_legacy_master_group"
    ("key", "name", "category", "barcode", "is_loose", "unit", "basePrice",
     "imageUrl", "preset_weights", "preset_prices", "ratePerKg")
SELECT
    CASE WHEN NULLIF(btrim("barcode"), '') IS NOT NULL
         THEN 'b:' || btrim("barcode")
         ELSE 'n:' || "name" || E'\x1f' || "category" END,
    MIN("name"),
    MIN("category"),
    MAX(NULLIF(btrim("barcode"), '')),
    BOOL_OR("is_loose"),
    MIN("unit"),
    MIN("price"),
    -- Keep an image only when every non-deleted row in the group has the same
    -- non-empty URL: one shop with a URL and another with none must not copy it.
    CASE WHEN COUNT(DISTINCT NULLIF("imageUrl", '')) = 1
          AND COUNT(*) FILTER (WHERE NULLIF("imageUrl", '') IS NULL) = 0
         THEN MIN(NULLIF("imageUrl", '')) ELSE NULL END,
    COALESCE(MIN("preset_weights"), '{}'::DECIMAL(12, 3)[]),
    COALESCE(MIN("preset_prices"), '{}'::DECIMAL(12, 2)[]),
    MAX("rate_per_kg")
FROM "Product"
WHERE "deletedAt" IS NULL
GROUP BY 1;

-- Reuse an existing master row with the same barcode (or name + category when
-- there is no barcode); never overwrite it.
INSERT INTO "MasterProduct"
    ("id", "name", "category", "barcode", "is_loose", "unit", "basePrice",
     "imageUrl", "preset_weights", "preset_prices", "ratePerKg", "createdAt", "updatedAt")
SELECT
    'mpl_' || REPLACE(gen_random_uuid()::TEXT, '-', ''),
    g."name", g."category", g."barcode", g."is_loose", g."unit", g."basePrice",
    g."imageUrl", g."preset_weights", g."preset_prices", g."ratePerKg",
    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "_legacy_master_group" g
WHERE NOT EXISTS (
    SELECT 1 FROM "MasterProduct" m
    WHERE (g."barcode" IS NOT NULL AND m."barcode" = g."barcode")
       OR (g."barcode" IS NULL AND m."barcode" IS NULL
           AND m."name" = g."name" AND m."category" = g."category")
)
ON CONFLICT ("barcode") DO NOTHING;

CREATE TEMP TABLE "_legacy_master_map" ("key" TEXT PRIMARY KEY, "masterId" TEXT NOT NULL);

INSERT INTO "_legacy_master_map" ("key", "masterId")
SELECT DISTINCT ON (g."key") g."key", m."id"
FROM "_legacy_master_group" g
JOIN "MasterProduct" m
  ON (g."barcode" IS NOT NULL AND m."barcode" = g."barcode")
  OR (g."barcode" IS NULL AND m."barcode" IS NULL
      AND m."name" = g."name" AND m."category" = g."category")
ORDER BY g."key", m."id";

-- Old product ID -> (master ID, target ShopProduct ID). If the master is already
-- enabled at that shop, point at the existing row and mark the pair as reused so
-- its price/stock/threshold are never overwritten. Otherwise reuse the legacy ID
-- unless it is already taken, in which case generate a new ID.
CREATE TEMP TABLE "_legacy_product_map" (
    "oldId" TEXT PRIMARY KEY,
    "masterId" TEXT NOT NULL,
    "newId" TEXT NOT NULL,
    "reusedExisting" BOOLEAN NOT NULL
);

INSERT INTO "_legacy_product_map" ("oldId", "masterId", "newId", "reusedExisting")
SELECT
    p."id",
    mm."masterId",
    COALESCE(
        (SELECT sp."id" FROM "ShopProduct" sp
         WHERE sp."shopId" = p."shopId" AND sp."masterProductId" = mm."masterId"
         ORDER BY sp."id" LIMIT 1),
        CASE WHEN EXISTS (SELECT 1 FROM "ShopProduct" sp WHERE sp."id" = p."id")
             THEN 'spl_' || REPLACE(gen_random_uuid()::TEXT, '-', '')
             ELSE p."id" END
    ),
    EXISTS (SELECT 1 FROM "ShopProduct" sp
            WHERE sp."shopId" = p."shopId" AND sp."masterProductId" = mm."masterId")
FROM "Product" p
JOIN "_legacy_master_map" mm
  ON mm."key" = CASE WHEN NULLIF(btrim(p."barcode"), '') IS NOT NULL
                     THEN 'b:' || btrim(p."barcode")
                     ELSE 'n:' || p."name" || E'\x1f' || p."category" END
WHERE p."deletedAt" IS NULL;

INSERT INTO "ShopProduct"
    ("id", "shopId", "masterProductId", "isEnabled", "shopPrice", "shopRatePerKg",
     "costPrice", "stockQuantity", "lowStockThreshold", "shopBarcode", "isOnline",
     "onlinePrice", "deletedAt", "createdAt", "updatedAt")
SELECT
    pm."newId",
    p."shopId",
    pm."masterId",
    TRUE,
    COALESCE(p."price", mp."basePrice"),
    p."rate_per_kg",
    p."costPrice",
    p."stockQuantity",
    p."lowStockThreshold",
    NULLIF(btrim(p."barcode"), ''),
    p."isOnline",
    p."onlinePrice",
    p."deletedAt",
    p."createdAt",
    p."updatedAt"
FROM "Product" p
JOIN "_legacy_product_map" pm ON pm."oldId" = p."id"
JOIN "MasterProduct" mp ON mp."id" = pm."masterId"
WHERE p."deletedAt" IS NULL AND NOT pm."reusedExisting"
ON CONFLICT ("shopId", "masterProductId") DO NOTHING;

-- Batches keep their IDs where possible; remap on collision as for products.
CREATE TEMP TABLE "_legacy_batch_map" (
    "oldId" TEXT PRIMARY KEY,
    "newId" TEXT NOT NULL,
    "shopProductId" TEXT NOT NULL
);

INSERT INTO "_legacy_batch_map" ("oldId", "newId", "shopProductId")
SELECT
    b."id",
    CASE WHEN EXISTS (SELECT 1 FROM "ShopProductBatch" sb WHERE sb."id" = b."id")
         THEN 'sbl_' || REPLACE(gen_random_uuid()::TEXT, '-', '')
         ELSE b."id" END,
    COALESCE(
        (SELECT sp."id" FROM "ShopProduct" sp
         WHERE sp."shopId" = p."shopId" AND sp."masterProductId" = pm."masterId"
         ORDER BY sp."id" LIMIT 1),
        pm."newId"
    )
FROM "ProductBatch" b
JOIN "Product" p ON p."id" = b."productId"
JOIN "_legacy_product_map" pm ON pm."oldId" = b."productId"
WHERE b."deletedAt" IS NULL;

INSERT INTO "ShopProductBatch"
    ("id", "shopProductId", "batchNo", "expiryDate", "mrp", "costPrice",
     "quantity", "receivedAt", "deletedAt", "createdAt", "updatedAt")
SELECT
    bm."newId", bm."shopProductId", b."batchNo", b."expiryDate", b."mrp",
    b."costPrice", b."quantity", b."receivedAt", b."deletedAt",
    b."createdAt", b."updatedAt"
FROM "ProductBatch" b
JOIN "_legacy_batch_map" bm ON bm."oldId" = b."id"
WHERE b."deletedAt" IS NULL;

-- Order history: custom items keep NULL IDs; rows already on the new path are
-- not overwritten.
UPDATE "OrderItem" oi
SET "shopProductId" = COALESCE(
    (SELECT sp."id" FROM "ShopProduct" sp
     WHERE sp."shopId" = p."shopId" AND sp."masterProductId" = pm."masterId"
     ORDER BY sp."id" LIMIT 1),
    pm."newId"
)
FROM "_legacy_product_map" pm
JOIN "Product" p ON p."id" = pm."oldId"
WHERE oi."productId" = pm."oldId" AND oi."shopProductId" IS NULL;

UPDATE "OrderItem" oi
SET "shopProductBatchId" = bm."newId"
FROM "_legacy_batch_map" bm
WHERE oi."batchId" = bm."oldId" AND oi."shopProductBatchId" IS NULL;

