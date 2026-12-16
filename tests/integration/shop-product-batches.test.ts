import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authHeaders, login, testApp } from "../helpers/auth.js";
import { closeTestPrisma, seedShop, testPrisma, truncateAll, type Seed } from "../helpers/db.js";

let app: ReturnType<typeof testApp>;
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

type Batch = {
  id: string;
  shopProductId: string;
  batchNo: string;
  expiryDate: string | null;
  mrp: string | number | null;
  costPrice: string | number;
  quantity: string | number;
  deletedAt: string | null;
};
type BatchBody = { batch: Batch };
type BatchList = { batches: Batch[] };

async function tokenFor(email: "owner@test.local" | "staff@test.local"): Promise<string> {
  return login(app, email, email.startsWith("staff") ? "staffpass1" : "ownerpass1");
}

function batchInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shopProductId: "sp1",
    batchNo: "BATCH-001",
    expiryDate: "2027-06-01T00:00:00.000Z",
    mrp: 120,
    costPrice: 70,
    quantity: 20,
    ...overrides,
  };
}

async function createBatch(token: string, overrides: Record<string, unknown> = {}): Promise<Batch> {
  const res = await app.request("/api/shop-products/batches", {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify(batchInput(overrides)),
  });
  if (res.status !== 201) throw new Error(`createBatch: ${res.status} ${await res.text()}`);
  return ((await res.json()) as BatchBody).batch;
}

async function stock(id: string): Promise<number> {
  const row = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id } });
  return Number(row.stockQuantity);
}

describe("shop-product batch CRUD", () => {
  it("serves all five /batches routes (declared before /:id) and moves product stock", async () => {
    const h = authHeaders(await tokenFor("owner@test.local"));

    const created = await app.request("/api/shop-products/batches", {
      method: "POST",
      headers: h,
      body: JSON.stringify(batchInput()),
    });
    expect(created.status).toBe(201);
    const batch = ((await created.json()) as BatchBody).batch;
    expect(batch).toMatchObject({ shopProductId: "sp1", batchNo: "BATCH-001" });
    expect(Number(batch.quantity)).toBe(20);
    expect(Number(batch.costPrice)).toBe(70);
    expect(Number(batch.mrp)).toBe(120);
    expect(await stock("sp1")).toBe(120);

    const listed = await app.request("/api/shop-products/batches?shopProductId=sp1", { headers: h });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as BatchList).batches.map((b) => b.id)).toEqual([batch.id]);

    const patched = await app.request(`/api/shop-products/batches/${batch.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ quantity: 25, mrp: 130 }),
    });
    expect(patched.status).toBe(200);
    expect(Number(((await patched.json()) as BatchBody).batch.quantity)).toBe(25);
    expect(await stock("sp1")).toBe(125);

    const removed = await app.request(`/api/shop-products/batches/${batch.id}`, { method: "DELETE", headers: h });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as { softDeleted: boolean }).softDeleted).toBe(true);
    expect(await stock("sp1")).toBe(100);

    const restored = await app.request(`/api/shop-products/batches/${batch.id}/restore`, { method: "POST", headers: h });
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as BatchBody).batch.deletedAt).toBeNull();
    expect(await stock("sp1")).toBe(125);

    // The ordinary /:id routes still work — the batch paths were not swallowed.
    const ownerPatch = await app.request("/api/shop-products/sp1", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ isEnabled: false }),
    });
    expect(ownerPatch.status).toBe(200);
  });

  it("denies permitted STAFF on all five batch routes", async () => {
    const owner = await tokenFor("owner@test.local");
    const batch = await createBatch(owner);
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    const h = authHeaders(await tokenFor("staff@test.local"));

    const requests: Array<{ path: string; method: string; body?: string }> = [
      { path: "/api/shop-products/batches?shopProductId=sp1", method: "GET" },
      { path: "/api/shop-products/batches", method: "POST", body: JSON.stringify(batchInput({ batchNo: "STAFF" })) },
      { path: `/api/shop-products/batches/${batch.id}`, method: "PATCH", body: JSON.stringify({ quantity: 1 }) },
      { path: `/api/shop-products/batches/${batch.id}`, method: "DELETE" },
      { path: `/api/shop-products/batches/${batch.id}/restore`, method: "POST" },
    ];
    for (const { path, method, body } of requests) {
      const res = await app.request(path, { method, headers: h, body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("FORBIDDEN");
    }
    expect(await stock("sp1")).toBe(120);
    expect(Number((await testPrisma().shopProductBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity)).toBe(20);
  });

  it("opens one alert on a downward quantity crossing and resolves it on the way up", async () => {
    await testPrisma().shopProduct.update({ where: { id: "sp1" }, data: { stockQuantity: 5, lowStockThreshold: 5 } });
    const token = await tokenFor("owner@test.local");
    const h = authHeaders(token);
    const batch = await createBatch(token, { quantity: 10 }); // 5 -> 15, crosses up with no open alert
    expect(await testPrisma().stockAlert.count({ where: { shopProductId: "sp1" } })).toBe(0);

    const down = await app.request(`/api/shop-products/batches/${batch.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ quantity: 0 }),
    });
    expect(down.status).toBe(200);
    expect(await stock("sp1")).toBe(5);

    const alerts = await testPrisma().stockAlert.findMany({ where: { shopProductId: "sp1" } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ shopId: seed.shopId, nameSnapshot: "Test Prod 1", unit: "pcs", resolvedAt: null });
    expect(Number(alerts[0]!.stockQuantity)).toBe(5);
    expect(Number(alerts[0]!.threshold)).toBe(5);

    // A second downward edit while still low must not duplicate the alert.
    const again = await app.request(`/api/shop-products/batches/${batch.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ quantity: 0 }),
    });
    expect(again.status).toBe(200);
    expect(await testPrisma().stockAlert.count({ where: { shopProductId: "sp1" } })).toBe(1);

    const up = await app.request(`/api/shop-products/batches/${batch.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ quantity: 10 }),
    });
    expect(up.status).toBe(200);
    expect(await stock("sp1")).toBe(15);
    const resolved = await testPrisma().stockAlert.findUniqueOrThrow({ where: { id: alerts[0]!.id } });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
  });

  it("records the crossing on soft delete and on restore", async () => {
    await testPrisma().shopProduct.update({ where: { id: "sp1" }, data: { lowStockThreshold: 110 } });
    const token = await tokenFor("owner@test.local");
    const h = authHeaders(token);
    const batch = await createBatch(token, { quantity: 20 }); // 100 -> 120
    expect(await testPrisma().stockAlert.count({ where: { shopProductId: "sp1" } })).toBe(0);

    const removed = await app.request(`/api/shop-products/batches/${batch.id}`, { method: "DELETE", headers: h });
    expect(removed.status).toBe(200);
    expect(await stock("sp1")).toBe(100);
    const alerts = await testPrisma().stockAlert.findMany({ where: { shopProductId: "sp1" } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.resolvedAt).toBeNull();

    const restored = await app.request(`/api/shop-products/batches/${batch.id}/restore`, { method: "POST", headers: h });
    expect(restored.status).toBe(200);
    expect(await stock("sp1")).toBe(120);
    const resolved = await testPrisma().stockAlert.findUniqueOrThrow({ where: { id: alerts[0]!.id } });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
  });

  it("keeps every batch inside the caller's shop and ignores a query/body shopId", async () => {
    const p = testPrisma();
    await p.shop.create({ data: { id: "shop_other", code: "GB-OTHER", name: "Other Shop" } });
    await p.masterProduct.create({ data: { id: "mp_other", name: "Other Prod", category: "Test", unit: "pcs", isActive: true } });
    await p.shopProduct.create({
      data: {
        id: "sp_other",
        shopId: "shop_other",
        masterProductId: "mp_other",
        isEnabled: true,
        costPrice: 1,
        stockQuantity: 50,
        lowStockThreshold: 5,
      },
    });
    const foreign = await p.shopProductBatch.create({
      data: { shopProductId: "sp_other", batchNo: "FOREIGN", costPrice: 1, quantity: 10 },
    });
    const h = authHeaders(await tokenFor("owner@test.local"));

    const listed = await app.request("/api/shop-products/batches?shopProductId=sp_other&shopId=shop_other", { headers: h });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as BatchList).batches).toEqual([]);

    const create = await app.request("/api/shop-products/batches", {
      method: "POST",
      headers: h,
      body: JSON.stringify(batchInput({ shopProductId: "sp_other", shopId: seed.shopId })),
    });
    expect(create.status).toBe(403);
    expect(((await create.json()) as { code: string }).code).toBe("FORBIDDEN");

    for (const req of [
      { method: "PATCH", path: `/api/shop-products/batches/${foreign.id}`, body: JSON.stringify({ quantity: 99 }) },
      { method: "DELETE", path: `/api/shop-products/batches/${foreign.id}` },
      { method: "POST", path: `/api/shop-products/batches/${foreign.id}/restore` },
    ]) {
      const res = await app.request(req.path, { method: req.method, headers: h, body: req.body });
      expect(res.status, `${req.method} ${req.path}`).toBe(403);
    }
    expect(Number((await p.shopProductBatch.findUniqueOrThrow({ where: { id: foreign.id } })).quantity)).toBe(10);
    expect(await stock("sp_other")).toBe(50);

    // A body shopId cannot redirect an own-shop create either.
    const own = await createBatch(await tokenFor("owner@test.local"), { shopId: "shop_other" });
    const created = await p.shopProductBatch.findUniqueOrThrow({ where: { id: own.id }, include: { shopProduct: true } });
    expect(created.shopProduct.shopId).toBe(seed.shopId);
  });

  it("validates batch input and rejects impossible quantity edits", async () => {
    const h = authHeaders(await tokenFor("owner@test.local"));
    for (const bad of [
      batchInput({ batchNo: "" }),
      batchInput({ quantity: -1 }),
      batchInput({ costPrice: -5 }),
      batchInput({ shopProductId: "missing" }),
    ]) {
      const res = await app.request("/api/shop-products/batches", {
        method: "POST",
        headers: h,
        body: JSON.stringify(bad),
      });
      expect(res.status, JSON.stringify(bad)).toBeGreaterThanOrEqual(400);
      expect(res.status, JSON.stringify(bad)).toBeLessThan(500);
    }
    const batch = await createBatch(await tokenFor("owner@test.local"));
    const badPatch = await app.request(`/api/shop-products/batches/${batch.id}`, {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ quantity: -1 }),
    });
    expect(badPatch.status).toBe(400);
    expect(await stock("sp1")).toBe(120);
  });

  it("rolls back the batch create when the guarded stock update affects no rows", async () => {
    const p = testPrisma();
    // Force the race deterministically: the BEFORE INSERT trigger soft-deletes
    // the ShopProduct inside the same transaction, so the guarded updateMany
    // that follows the batch insert matches zero rows.
    await p.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "sg_batches_invalidate" ON "ShopProductBatch"`);
    await p.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "sg_batches_invalidate_sp"()`);
    await p.$executeRawUnsafe(`
      CREATE FUNCTION "sg_batches_invalidate_sp"() RETURNS trigger AS $$
      BEGIN
        UPDATE "ShopProduct" SET "deletedAt" = now() WHERE id = NEW."shopProductId";
        RETURN NEW;
      END; $$ LANGUAGE plpgsql
    `);
    await p.$executeRawUnsafe(`
      CREATE TRIGGER "sg_batches_invalidate" BEFORE INSERT ON "ShopProductBatch"
      FOR EACH ROW EXECUTE FUNCTION "sg_batches_invalidate_sp"()
    `);
    try {
      const h = authHeaders(await tokenFor("owner@test.local"));
      const res = await app.request("/api/shop-products/batches", {
        method: "POST",
        headers: h,
        body: JSON.stringify(batchInput({ batchNo: "ROLLBACK" })),
      });
      expect(res.status).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe("NOT_FOUND");

      // The failed stock update must roll the batch insert back with it.
      expect(await p.shopProductBatch.count({ where: { shopProductId: "sp1" } })).toBe(0);
      const product = await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } });
      expect(product.deletedAt).toBeNull();
      expect(Number(product.stockQuantity)).toBe(100);
    } finally {
      await p.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "sg_batches_invalidate" ON "ShopProductBatch"`);
      await p.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "sg_batches_invalidate_sp"()`);
    }
  });
});
