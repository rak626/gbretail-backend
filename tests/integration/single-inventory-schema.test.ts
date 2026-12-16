import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeTestPrisma, seedShop, testDatabaseUrl, testPrisma, truncateAll, type Seed } from "../helpers/db.js";

const MIGRATION_SQL = readFileSync(
  fileURLToPath(new URL("../../prisma/migrations/20261202090000_single_inventory_path/migration.sql", import.meta.url)),
  "utf8"
);

const FIXTURE_SCHEMA = "inventory_migration_fixture";

// Mirrors the real constraints that the backfill's ShopProduct insert must respect.
const FIXTURE_TABLES = `
  CREATE TABLE "Shop" ("id" TEXT PRIMARY KEY);
  CREATE TABLE "User" ("id" TEXT PRIMARY KEY);
  CREATE TABLE "MasterProduct" (
    "id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "category" TEXT NOT NULL,
    "brand" TEXT, "barcode" TEXT UNIQUE, "is_loose" BOOLEAN NOT NULL DEFAULT false,
    "unit" TEXT NOT NULL DEFAULT 'pcs', "basePrice" DECIMAL(12,2),
    "imageUrl" TEXT, "preset_weights" DECIMAL(12,3)[] NOT NULL DEFAULT '{}',
    "preset_prices" DECIMAL(12,2)[] NOT NULL DEFAULT '{}',
    "isActive" BOOLEAN NOT NULL DEFAULT true, "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE "ShopProduct" (
    "id" TEXT PRIMARY KEY, "shopId" TEXT NOT NULL, "masterProductId" TEXT NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true, "shopPrice" DECIMAL(12,2),
    "costPrice" DECIMAL(12,2) NOT NULL DEFAULT 0, "stockQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "lowStockThreshold" DECIMAL(12,3) NOT NULL DEFAULT 10, "shopBarcode" TEXT,
    "isOnline" BOOLEAN NOT NULL DEFAULT false, "onlinePrice" DECIMAL(12,2),
    "deletedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShopProduct_shopId_masterProductId_key" UNIQUE ("shopId","masterProductId"),
    CONSTRAINT "ShopProduct_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id"),
    CONSTRAINT "ShopProduct_masterProductId_fkey" FOREIGN KEY ("masterProductId") REFERENCES "MasterProduct"("id"),
    CONSTRAINT "ShopProduct_stock_nonneg" CHECK ("stockQuantity" >= 0),
    CONSTRAINT "ShopProduct_threshold_nonneg" CHECK ("lowStockThreshold" >= 0)
  );
  CREATE TABLE "ShopProductBatch" (
    "id" TEXT PRIMARY KEY, "shopProductId" TEXT NOT NULL, "batchNo" TEXT NOT NULL,
    "expiryDate" TIMESTAMP(3), "mrp" DECIMAL(12,2), "costPrice" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "quantity" DECIMAL(12,3) NOT NULL DEFAULT 0, "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ShopProductBatch_shopProductId_fkey" FOREIGN KEY ("shopProductId") REFERENCES "ShopProduct"("id")
  );
  CREATE TABLE "Product" (
    "id" TEXT PRIMARY KEY, "shopId" TEXT NOT NULL, "name" TEXT NOT NULL,
    "is_loose" BOOLEAN NOT NULL DEFAULT false, "rate_per_kg" DECIMAL(12,2),
    "barcode" TEXT, "price" DECIMAL(12,2), "costPrice" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "unit" TEXT NOT NULL DEFAULT 'pcs', "category" TEXT NOT NULL,
    "preset_weights" DECIMAL(12,3)[] NOT NULL DEFAULT '{}',
    "preset_prices" DECIMAL(12,2)[] NOT NULL DEFAULT '{}',
    "stockQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "lowStockThreshold" DECIMAL(12,3) NOT NULL DEFAULT 10,
    "isOnline" BOOLEAN NOT NULL DEFAULT false, "onlinePrice" DECIMAL(12,2),
    "imageUrl" TEXT, "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Product_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "Shop"("id")
  );
  CREATE TABLE "ProductBatch" (
    "id" TEXT PRIMARY KEY, "productId" TEXT NOT NULL, "shopId" TEXT NOT NULL,
    "batchNo" TEXT NOT NULL, "expiryDate" TIMESTAMP(3), "mrp" DECIMAL(12,2),
    "costPrice" DECIMAL(12,2) NOT NULL DEFAULT 0, "quantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductBatch_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id")
  );
  CREATE TABLE "OrderItem" (
    "id" TEXT PRIMARY KEY, "orderId" TEXT NOT NULL, "productId" TEXT, "batchId" TEXT,
    "shopProductId" TEXT, "shopProductBatchId" TEXT, "name" TEXT NOT NULL,
    "price" DECIMAL(12,2) NOT NULL, "unit" TEXT NOT NULL, "quantity" DECIMAL(12,3),
    "lineTotal" DECIMAL(12,2) NOT NULL, "isCustom" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE "StockTransfer" ("id" TEXT PRIMARY KEY, "status" TEXT NOT NULL DEFAULT 'requested');
  CREATE TABLE "StockTransferItem" ("id" TEXT PRIMARY KEY, "transferId" TEXT NOT NULL);
`;

async function withMigrationFixture(
  seedSql: string,
  check: (client: Client) => Promise<void>
): Promise<void> {
  const client = new Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS "${FIXTURE_SCHEMA}" CASCADE`);
    await client.query(`CREATE SCHEMA "${FIXTURE_SCHEMA}"`);
    await client.query(`SET search_path TO "${FIXTURE_SCHEMA}"`);
    await client.query(FIXTURE_TABLES);
    await client.query(seedSql);
    await client.query(MIGRATION_SQL);
    await check(client);
  } finally {
    await client.query("RESET search_path");
    await client.query(`DROP SCHEMA IF EXISTS "${FIXTURE_SCHEMA}" CASCADE`);
    await client.end();
  }
}

let seed: Seed;

beforeEach(async () => {
  await truncateAll();
  seed = await seedShop();
});

afterAll(async () => {
  await closeTestPrisma();
});

describe("single inventory path schema", () => {
  it("supports per-shop stock alerts and loose-rate fields and no legacy models", async () => {
    const p = testPrisma();
    expect((p as unknown as Record<string, unknown>).product).toBeUndefined();
    expect((p as unknown as Record<string, unknown>).stockTransfer).toBeUndefined();
    const alert = await p.stockAlert.create({
      data: {
        shopId: seed.shopId,
        shopProductId: seed.shopProductIds[0]!,
        nameSnapshot: "Atta",
        stockQuantity: 6,
        threshold: 10,
        unit: "kg",
      },
    });
    await p.stockAlertAcknowledgement.create({ data: { alertId: alert.id, userId: seed.ownerId } });
    const ack = await p.stockAlertAcknowledgement.findUniqueOrThrow({
      where: { alertId_userId: { alertId: alert.id, userId: seed.ownerId } },
    });
    expect(ack.alertId).toBe(alert.id);
    expect(ack.readAt).toBeInstanceOf(Date);

    await p.masterProduct.update({ where: { id: seed.masterProductIds[0]! }, data: { ratePerKg: 90 } });
    await p.shopProduct.update({ where: { id: seed.shopProductIds[0]! }, data: { shopRatePerKg: 95 } });
    expect(Number((await p.masterProduct.findUniqueOrThrow({ where: { id: seed.masterProductIds[0]! } })).ratePerKg)).toBe(90);
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: seed.shopProductIds[0]! } })).shopRatePerKg)).toBe(95);
  });

  it("converts duplicate barcodes and a colliding legacy id without overwriting rows or order history", async () => {
    await withMigrationFixture(
      `
        -- Existing ShopProduct whose id collides with a legacy Product id.
        INSERT INTO "Shop" ("id") VALUES ('shop_a'), ('shop_b');
        INSERT INTO "MasterProduct" ("id","name","category","barcode") VALUES ('mp_existing','Existing','T','EXISTING1');
        INSERT INTO "ShopProduct" ("id","shopId","masterProductId","shopPrice")
          VALUES ('colliding-id','shop_a','mp_existing',999);
        INSERT INTO "Product"
          ("id","shopId","name","category","barcode","price","costPrice","stockQuantity","lowStockThreshold","rate_per_kg")
        VALUES
          ('legacy_a','shop_a','Atta','Staples','SHARED1',100,70,40,10,90),
          ('legacy_b','shop_b','Atta','Staples','SHARED1',110,75,20,5,95),
          ('colliding-id','shop_a','Colliding','T','COLLIDE1',50,30,15,4,NULL),
          ('legacy_deleted','shop_b','Deleted','T','DELETED1',10,5,0,1,NULL);
        UPDATE "Product" SET "deletedAt" = CURRENT_TIMESTAMP WHERE "id" = 'legacy_deleted';
        INSERT INTO "ProductBatch" ("id","productId","shopId","batchNo","quantity")
          VALUES ('batch_a','legacy_a','shop_a','B1',40);
        INSERT INTO "OrderItem" ("id","orderId","productId","batchId","name","price","unit","lineTotal")
        VALUES
          ('oi_a','order_a','legacy_a','batch_a','Atta',100,'kg',100),
          ('oi_b','order_b','legacy_b',NULL,'Atta',110,'kg',110),
          ('oi_c','order_c','colliding-id',NULL,'Colliding',50,'pcs',50),
          ('oi_custom','order_d',NULL,NULL,'Custom',5,'pcs',5);
      `,
      async (client) => {
        const masters = await client.query<{ id: string; barcode: string | null }>(`SELECT "id","barcode" FROM "MasterProduct" ORDER BY "barcode"`);
        expect(masters.rows.filter((r) => r.barcode === "SHARED1")).toHaveLength(1);
        expect(masters.rows.map((r) => r.barcode)).not.toContain("DELETED1");

        const shopProducts = await client.query<{ id: string; shopid: string; price: string }>(`
          SELECT "id","shopId" AS shopid,"shopPrice" AS price FROM "ShopProduct" ORDER BY "shopId"
        `);
        expect(shopProducts.rows).toHaveLength(4); // one pre-existing + three migrated rows
        const untouched = shopProducts.rows.find((r) => r.id === "colliding-id")!;
        expect(untouched.price).toBe("999.00"); // never overwritten
        const migrated = shopProducts.rows.filter((r) => r.id !== "colliding-id");
        expect(new Set(migrated.map((r) => r.id)).size).toBe(3);
        expect(migrated.map((r) => r.price).sort()).toEqual(["100.00", "110.00", "50.00"]);

        const items = await client.query<{ id: string; shopproductid: string | null; shopproductbatchid: string | null }>(`
          SELECT "id","shopProductId" AS shopproductid,"shopProductBatchId" AS shopproductbatchid FROM "OrderItem" ORDER BY "id"
        `);
        const byId = new Map(items.rows.map((r) => [r.id, r]));
        expect(byId.get("oi_a")!.shopproductid).toBe(migrated.find((r) => r.shopid === "shop_a" && r.price === "100.00")!.id);
        expect(byId.get("oi_a")!.shopproductbatchid).toBe("batch_a");
        expect(byId.get("oi_b")!.shopproductid).toBe(migrated.find((r) => r.shopid === "shop_b")!.id);
        const remapped = byId.get("oi_c")!.shopproductid;
        expect(remapped).not.toBe("colliding-id");
        expect(migrated.some((r) => r.id === remapped)).toBe(true);
        expect(byId.get("oi_custom")!.shopproductid).toBeNull();
      }
    );
  });

  it("reuses a master product already enabled at the legacy product's shop", async () => {
    await withMigrationFixture(
      `
        INSERT INTO "Shop" ("id") VALUES ('shop_seed');
        -- Same name/category and no barcode as the legacy product below.
        INSERT INTO "MasterProduct" ("id","name","category") VALUES ('mp_seed','Test Prod 1','Test');
        INSERT INTO "ShopProduct"
          ("id","shopId","masterProductId","shopPrice","stockQuantity","lowStockThreshold")
          VALUES ('sp_seed','shop_seed','mp_seed',999,7,3);
        INSERT INTO "Product"
          ("id","shopId","name","category","price","costPrice","stockQuantity","lowStockThreshold","rate_per_kg")
          VALUES ('legacy_seed','shop_seed','Test Prod 1','Test',100,70,40,10,90);
        INSERT INTO "OrderItem" ("id","orderId","productId","name","price","unit","lineTotal")
          VALUES ('oi_seed','order_seed','legacy_seed','Test Prod 1',100,'pcs',100);
      `,
      async (client) => {
        const masters = await client.query<{ id: string }>(`SELECT "id" FROM "MasterProduct"`);
        expect(masters.rows.map((r) => r.id)).toEqual(["mp_seed"]); // no duplicate master

        const rows = await client.query<{ id: string; price: string; stock: string; threshold: string }>(`
          SELECT "id","shopPrice" AS price,"stockQuantity" AS stock,"lowStockThreshold" AS threshold
          FROM "ShopProduct" WHERE "shopId" = 'shop_seed'
        `);
        expect(rows.rows).toHaveLength(1);
        expect(rows.rows[0]).toMatchObject({ id: "sp_seed", price: "999.00", stock: "7.000", threshold: "3.000" });

        const item = await client.query<{ shopproductid: string | null }>(
          `SELECT "shopProductId" AS shopproductid FROM "OrderItem" WHERE "id" = 'oi_seed'`
        );
        expect(item.rows[0]!.shopproductid).toBe("sp_seed");
      }
    );
  });
});
