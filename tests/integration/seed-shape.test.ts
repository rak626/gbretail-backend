import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { products } from "../../src/data/products.js";
import type { createApp } from "../../src/app.js";
import { testApp, login } from "../helpers/auth.js";
import { truncateAll, seedShop, testPrisma, testDatabaseUrl, closeTestPrisma, type Seed } from "../helpers/db.js";

const run = promisify(execFile);
const backendDir = fileURLToPath(new URL("../..", import.meta.url));
const seedPath = fileURLToPath(new URL("../../prisma/seed.ts", import.meta.url));

let app: ReturnType<typeof createApp>;
let seed: Seed;

beforeAll(() => {
  app = testApp();
});

afterAll(async () => {
  await closeTestPrisma();
});

beforeEach(async () => {
  await truncateAll();
  seed = await seedShop();
});

describe("seed data shape", () => {
  it("gives every shop product a master, stock and a low-stock threshold", async () => {
    const rows = await testPrisma().shopProduct.findMany({ include: { masterProduct: true } });
    expect(rows).toHaveLength(seed.shopProductIds.length);
    for (const row of rows) {
      expect(row.masterProduct).toBeTruthy();
      expect(Number(row.stockQuantity)).toBeGreaterThan(0);
      expect(Number(row.lowStockThreshold)).toBeGreaterThan(0);
    }
  });

  it("keeps the seeded owner and staff logins working", async () => {
    expect(typeof (await login(app, "owner@test.local", "ownerpass1"))).toBe("string");
    expect(typeof (await login(app, "staff@test.local", "staffpass1"))).toBe("string");
  });

  it("reseeds one shared master per product with per-shop listings and batches", async () => {
    await truncateAll();
    const p = testPrisma();
    // Old per-shop-master shape: a stale master still has a live listing. One
    // reseed must reassign that listing and then remove the orphaned master.
    await p.shop.create({ data: { id: "shop_stale", code: "GB-STALE-1", name: "Stale Shop" } });
    await p.masterProduct.create({
      data: { id: "m1_p1", name: "Old Sugar", category: "Test", barcode: "stale-demo-barcode", unit: "kg" },
    });
    await p.shopProduct.create({
      data: {
        id: "p1_p1",
        shopId: "shop_stale",
        masterProductId: "m1_p1",
        shopPrice: 40,
        costPrice: 31.2,
        stockQuantity: 100,
        lowStockThreshold: 5,
      },
    });
    await run("npm", ["run", "db:seed"], {
      cwd: backendDir,
      env: { ...process.env, DATABASE_URL: testDatabaseUrl() },
    });

    const masters = await p.masterProduct.findMany();
    expect(masters).toHaveLength(products.length);
    for (const product of products) {
      const master = masters.find((m) => m.id === `m_${product.id}`);
      expect(master).toBeTruthy();
      expect(master!.barcode).toBe(product.barcode ?? null);
      expect(master!.ratePerKg?.toString() ?? null).toBe(product.rate_per_kg?.toString() ?? null);
      // Legacy `price` belongs on basePrice, never conflated with the per-kg rate.
      expect(master!.basePrice?.toString() ?? null).toBe(product.price?.toString() ?? null);
    }

    expect(await p.masterProduct.findUnique({ where: { id: "m1_p1" } })).toBeNull();
    const listings = await p.shopProduct.findMany({ include: { masterProduct: true, batches: true } });
    expect(listings).toHaveLength(products.length * 3);
    expect(new Set(listings.map((row) => row.masterProductId)).size).toBe(products.length);
    for (const row of listings) {
      expect(row.masterProduct).toBeTruthy();
      expect(Number(row.stockQuantity)).toBeGreaterThan(0);
      expect(Number(row.lowStockThreshold)).toBeGreaterThan(0);
      expect(row.batches).toHaveLength(2);
      expect(row.batches.reduce((sum, batch) => sum + Number(batch.quantity), 0)).toBe(100);
      expect(row.shopBarcode).toBeNull();
    }

    const loose = await p.shopProduct.findUniqueOrThrow({ where: { id: "p1_p1" } });
    expect(loose.shopRatePerKg?.toString()).toBe("40");
    expect(loose.shopPrice).toBeNull();
    const packed = await p.shopProduct.findUniqueOrThrow({ where: { id: "p1_p2" } });
    expect(packed.shopPrice?.toString()).toBe("28");
    expect(packed.shopRatePerKg).toBeNull();

    expect(typeof (await login(app, "owner1@shop.local", "owner123"))).toBe("string");
    expect(typeof (await login(app, "staff1@shop.local", "staff123"))).toBe("string");
  });

  it("writes no legacy inventory tables and no untyped product casts in the seed script", async () => {
    const source = await readFile(seedPath, "utf8");
    expect(source).not.toMatch(/prisma\.(product|stockTransfer)\w*/i);
    expect(source).not.toMatch(/\bas any\b/);
  });
});
