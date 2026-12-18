import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Role } from "@prisma/client";
import { authHeaders, login, testApp } from "../helpers/auth.js";
import { closeTestPrisma, seedShop, testPrisma, truncateAll, type Seed } from "../helpers/db.js";
import { hashPassword } from "../../src/lib/auth.js";
import { MAX_MONEY } from "../../src/lib/money.js";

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
  await testPrisma().user.create({
    data: {
      email: "super@test.local",
      name: "Super",
      passwordHash: await hashPassword("superpass1"),
      role: Role.SUPER_ADMIN,
      shopId: null,
    },
  });
});

type ApiProduct = {
  id: string;
  shopId: string;
  masterProductId: string;
  isEnabled: boolean;
  isOnline: boolean;
  shopPrice: number | string | null;
  shopRatePerKg: number | string | null;
  onlinePrice: number | string | null;
  shopBarcode: string | null;
  stockQuantity: number | string;
  lowStockThreshold: number | string;
  costPrice?: number | string;
  deletedAt?: string | null;
};
type ListBody = { shopProducts: ApiProduct[]; total: number; page: number; limit: number };
type OneBody = { shopProduct: ApiProduct };

async function tokenFor(email: "owner@test.local" | "staff@test.local" | "super@test.local"): Promise<string> {
  const password = email.startsWith("super") ? "superpass1" : email.startsWith("staff") ? "staffpass1" : "ownerpass1";
  return login(app, email, password);
}

describe("shop-product permissions, low stock and stock delta", () => {
  it("lets an unpermitted staff member read the billing catalog (own shop, no cost price)", async () => {
    const h = authHeaders(await tokenFor("staff@test.local"));

    // A query-string shopId must never widen the shop scope.
    const list = await app.request("/api/shop-products?shopId=shop_other", { headers: h });
    expect(list.status).toBe(200);
    const body = (await list.json()) as ListBody;
    expect(body.shopProducts.map((p) => p.id).sort()).toEqual(["sp1", "sp2", "sp3"]);
    for (const p of body.shopProducts) {
      expect(p.shopId).toBe("shop_test");
      expect(p).not.toHaveProperty("costPrice");
    }
  });

  it("denies an unpermitted staff member on inventory writes", async () => {
    const h = authHeaders(await tokenFor("staff@test.local"));
    const requests: Array<{ path: string; method: string; body?: string }> = [
      { path: "/api/shop-products/sp1", method: "PATCH", body: JSON.stringify({ isEnabled: false }) },
      { path: "/api/shop-products", method: "POST", body: JSON.stringify({ masterProductId: "mp1" }) },
      { path: "/api/shop-products/sp1/stock", method: "POST", body: JSON.stringify({ delta: 1 }) },
      { path: "/api/shop-products/sp1", method: "DELETE" },
    ];
    for (const { path, method, body } of requests) {
      const res = await app.request(path, { method, headers: h, body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("FORBIDDEN");
    }
    const sp = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: "sp1" } });
    expect(sp.isEnabled).toBe(true);
    expect(Number(sp.stockQuantity)).toBe(100);
  });

  it("lets a permitted staff member read, toggle isEnabled and post a delta, but no owner field", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    const h = authHeaders(await tokenFor("staff@test.local"));

    // A query-string shopId must never widen the shop scope.
    const list = await app.request("/api/shop-products?shopId=shop_other", { headers: h });
    expect(list.status).toBe(200);
    const body = (await list.json()) as ListBody;
    expect(body.shopProducts.map((p) => p.id).sort()).toEqual(["sp1", "sp2", "sp3"]);
    for (const p of body.shopProducts) expect(p).not.toHaveProperty("costPrice");

    const patch = await app.request("/api/shop-products/sp1", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({ isEnabled: false }),
    });
    expect(patch.status).toBe(200);
    const patched = ((await patch.json()) as OneBody).shopProduct;
    expect(patched.isEnabled).toBe(false);
    expect(patched).not.toHaveProperty("costPrice");

    const delta = await app.request("/api/shop-products/sp1/stock", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ delta: -5 }),
    });
    expect(delta.status).toBe(200);
    const adjusted = ((await delta.json()) as OneBody).shopProduct;
    expect(Number(adjusted.stockQuantity)).toBe(95);
    expect(adjusted).not.toHaveProperty("costPrice");

    const ownerFields: Array<[string, number | boolean | string]> = [
      ["shopPrice", 1],
      ["shopRatePerKg", 1],
      ["costPrice", 1],
      ["lowStockThreshold", 6],
      ["isOnline", true],
      ["stockQuantity", 50],
      ["shopBarcode", "STAFF1"],
      ["onlinePrice", 1],
    ];
    for (const [field, value] of ownerFields) {
      const res = await app.request("/api/shop-products/sp1", {
        method: "PATCH",
        headers: h,
        body: JSON.stringify({ [field]: value }),
      });
      expect(res.status, `PATCH ${field}`).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("FORBIDDEN");
    }
    expect((await app.request("/api/shop-products/sp1", { method: "DELETE", headers: h })).status).toBe(403);
  });

  it("lets a permitted staff member enable a master product with safe defaults and no costPrice", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    await testPrisma().masterProduct.create({
      data: { id: "mp_staff", name: "Staff Prod", category: "Test", unit: "pcs", basePrice: 75, isActive: true },
    });
    const res = await app.request("/api/shop-products", {
      method: "POST",
      headers: authHeaders(await tokenFor("staff@test.local")),
      body: JSON.stringify({ masterProductId: "mp_staff" }),
    });
    expect(res.status).toBe(201);
    const created = ((await res.json()) as OneBody).shopProduct;
    expect(created).toMatchObject({
      shopId: seed.shopId,
      masterProductId: "mp_staff",
      isEnabled: true,
      shopPrice: null,
      shopBarcode: null,
      isOnline: false,
      onlinePrice: null,
    });
    expect(Number(created.stockQuantity)).toBe(0);
    expect(Number(created.lowStockThreshold)).toBe(10);
    expect(created).not.toHaveProperty("costPrice");

    const row = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.shopId).toBe(seed.shopId);
    expect(Number(row.costPrice)).toBe(75);
    expect(row.shopPrice).toBeNull();
    expect(Number(row.stockQuantity)).toBe(0);
    expect(Number(row.lowStockThreshold)).toBe(10);
    expect(row.shopBarcode).toBeNull();
    expect(row.isOnline).toBe(false);
    expect(row.onlinePrice).toBeNull();
  });

  it("ignores owner-only fields in a permitted staff member's create body", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    await testPrisma().masterProduct.create({
      data: { id: "mp_staff_full", name: "Staff Full Prod", category: "Test", unit: "pcs", basePrice: 40, isActive: true },
    });
    const res = await app.request("/api/shop-products", {
      method: "POST",
      headers: authHeaders(await tokenFor("staff@test.local")),
      body: JSON.stringify({
        masterProductId: "mp_staff_full",
        shopPrice: 999,
        costPrice: 1,
        stockQuantity: 500,
        lowStockThreshold: 499,
        shopBarcode: "STAFF-CHOSEN",
        isOnline: true,
        onlinePrice: 888,
      }),
    });
    expect(res.status).toBe(201);
    const created = ((await res.json()) as OneBody).shopProduct;
    expect(created).not.toHaveProperty("costPrice");
    expect(created.shopPrice).toBeNull();
    expect(created.shopBarcode).toBeNull();
    expect(created.isOnline).toBe(false);
    expect(created.onlinePrice).toBeNull();

    const row = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.shopId).toBe(seed.shopId);
    expect(row.masterProductId).toBe("mp_staff_full");
    expect(row.isEnabled).toBe(true);
    expect(row.shopPrice).toBeNull();
    expect(Number(row.costPrice)).toBe(40);
    expect(Number(row.stockQuantity)).toBe(0);
    expect(Number(row.lowStockThreshold)).toBe(10);
    expect(row.shopBarcode).toBeNull();
    expect(row.isOnline).toBe(false);
    expect(row.onlinePrice).toBeNull();
  });

  it("still denies unpermitted staff while the owner keeps every create field", async () => {
    await testPrisma().masterProduct.create({
      data: { id: "mp_create_roles", name: "Role Prod", category: "Test", unit: "pcs", basePrice: 60, isActive: true },
    });
    const denied = await app.request("/api/shop-products", {
      method: "POST",
      headers: authHeaders(await tokenFor("staff@test.local")),
      body: JSON.stringify({ masterProductId: "mp_create_roles" }),
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe("FORBIDDEN");
    expect(await testPrisma().shopProduct.count({ where: { masterProductId: "mp_create_roles" } })).toBe(0);

    const createdRes = await app.request("/api/shop-products", {
      method: "POST",
      headers: authHeaders(await tokenFor("owner@test.local")),
      body: JSON.stringify({
        masterProductId: "mp_create_roles",
        shopPrice: 99,
        costPrice: 55,
        stockQuantity: 9,
        lowStockThreshold: 3,
        shopBarcode: "OWNER-NEW",
        isOnline: true,
        onlinePrice: 88,
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = ((await createdRes.json()) as OneBody).shopProduct;
    expect(created.shopId).toBe(seed.shopId);
    expect(created).toHaveProperty("costPrice");
    expect(Number(created.shopPrice)).toBe(99);
    expect(Number(created.costPrice)).toBe(55);
    expect(Number(created.stockQuantity)).toBe(9);
    expect(Number(created.lowStockThreshold)).toBe(3);
    expect(created.shopBarcode).toBe("OWNER-NEW");
    expect(created.isOnline).toBe(true);
    expect(Number(created.onlinePrice)).toBe(88);
  });

  it("lets the owner set a per-kg rate on create and PATCH, and clear it with null or an empty string", async () => {
    const h = authHeaders(await tokenFor("owner@test.local"));
    await testPrisma().masterProduct.create({
      data: { id: "mp_rate", name: "Loose Prod", category: "Test", unit: "kg", basePrice: 80, ratePerKg: 90, isActive: true },
    });

    const create = await app.request("/api/shop-products", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ masterProductId: "mp_rate", shopRatePerKg: 42.5 }),
    });
    expect(create.status).toBe(201);
    const created = ((await create.json()) as OneBody).shopProduct;
    expect(Number(created.shopRatePerKg)).toBe(42.5);
    expect(Number((await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: created.id } })).shopRatePerKg)).toBe(42.5);

    const patch = async (shopRatePerKg: unknown): Promise<ApiProduct> => {
      const res = await app.request(`/api/shop-products/${created.id}`, {
        method: "PATCH",
        headers: h,
        body: JSON.stringify({ shopRatePerKg }),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as OneBody).shopProduct;
    };
    const persistedRate = async (): Promise<number | null> => {
      const row = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: created.id } });
      return row.shopRatePerKg === null ? null : Number(row.shopRatePerKg);
    };

    expect(Number((await patch("45.75")).shopRatePerKg)).toBe(45.75);
    expect(await persistedRate()).toBe(45.75);
    expect((await patch("")).shopRatePerKg).toBeNull();
    expect(await persistedRate()).toBeNull();
    expect(Number((await patch(47)).shopRatePerKg)).toBe(47);
    expect(await persistedRate()).toBe(47);
    expect((await patch(null)).shopRatePerKg).toBeNull();
    expect(await persistedRate()).toBeNull();
  });

  it("rejects invalid owner per-kg rates with 400 VALIDATION on create and PATCH", async () => {
    const h = authHeaders(await tokenFor("owner@test.local"));
    await testPrisma().masterProduct.create({
      data: { id: "mp_bad_rate", name: "Bad Rate Prod", category: "Test", unit: "kg", basePrice: 80, isActive: true },
    });
    // JSON.stringify turns a literal NaN into null, so the JSON-representable
    // way to exercise parseMoney's NaN branch is the string "NaN".
    const invalid: unknown[] = [-1, "NaN", "nonsense", MAX_MONEY + 1];
    for (const shopRatePerKg of invalid) {
      const res = await app.request("/api/shop-products", {
        method: "POST",
        headers: h,
        body: JSON.stringify({ masterProductId: "mp_bad_rate", shopRatePerKg }),
      });
      expect(res.status, `POST rate ${String(shopRatePerKg)}`).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION");
    }
    expect(await testPrisma().shopProduct.count({ where: { masterProductId: "mp_bad_rate" } })).toBe(0);

    await testPrisma().shopProduct.update({ where: { id: "sp1" }, data: { shopRatePerKg: 12 } });
    for (const shopRatePerKg of invalid) {
      const res = await app.request("/api/shop-products/sp1", {
        method: "PATCH",
        headers: h,
        body: JSON.stringify({ shopRatePerKg }),
      });
      expect(res.status, `PATCH rate ${String(shopRatePerKg)}`).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION");
    }
    expect(Number((await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).shopRatePerKg)).toBe(12);
  });

  it("ignores shopRatePerKg in a permitted staff member's create body", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    await testPrisma().masterProduct.create({
      data: { id: "mp_staff_rate", name: "Staff Rate Prod", category: "Test", unit: "kg", basePrice: 30, ratePerKg: 20, isActive: true },
    });
    const res = await app.request("/api/shop-products", {
      method: "POST",
      headers: authHeaders(await tokenFor("staff@test.local")),
      body: JSON.stringify({ masterProductId: "mp_staff_rate", shopRatePerKg: 99 }),
    });
    expect(res.status).toBe(201);
    const created = ((await res.json()) as OneBody).shopProduct;
    expect(created.shopRatePerKg).toBeNull();
    expect(created).not.toHaveProperty("costPrice");
    const row = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.shopRatePerKg).toBeNull();
  });

  it("forbids a permitted staff member from writing shopRatePerKg", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    await testPrisma().shopProduct.update({ where: { id: "sp1" }, data: { shopRatePerKg: 12 } });
    const h = authHeaders(await tokenFor("staff@test.local"));
    for (const body of [{ shopRatePerKg: 99 }, { isEnabled: false, shopRatePerKg: 99 }]) {
      const res = await app.request("/api/shop-products/sp1", {
        method: "PATCH",
        headers: h,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("FORBIDDEN");
    }
    const row = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: "sp1" } });
    expect(Number(row.shopRatePerKg)).toBe(12);
    expect(row.isEnabled).toBe(true);
  });

  it("lets the owner set every field, create and soft-delete", async () => {
    const h = authHeaders(await tokenFor("owner@test.local"));
    const patch = await app.request("/api/shop-products/sp1", {
      method: "PATCH",
      headers: h,
      body: JSON.stringify({
        isEnabled: false,
        isOnline: true,
        shopPrice: 333,
        costPrice: 222,
        lowStockThreshold: 7,
        stockQuantity: 42,
        shopBarcode: "OWNER1",
        onlinePrice: 444,
      }),
    });
    expect(patch.status).toBe(200);
    const p = ((await patch.json()) as OneBody).shopProduct;
    expect(p).toMatchObject({ isEnabled: false, isOnline: true, shopBarcode: "OWNER1" });
    expect(Number(p.shopPrice)).toBe(333);
    expect(Number(p.costPrice)).toBe(222);
    expect(Number(p.stockQuantity)).toBe(42);
    expect(Number(p.lowStockThreshold)).toBe(7);
    expect(Number(p.onlinePrice)).toBe(444);

    await testPrisma().masterProduct.create({
      data: { id: "mp_new", name: "New Prod", category: "Test", unit: "pcs", isActive: true },
    });
    const create = await app.request("/api/shop-products", {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        masterProductId: "mp_new",
        shopPrice: 99,
        costPrice: 55,
        stockQuantity: 9,
        lowStockThreshold: 3,
        isOnline: true,
        onlinePrice: 88,
        shopBarcode: "NEW1",
      }),
    });
    expect(create.status).toBe(201);
    const created = ((await create.json()) as OneBody).shopProduct;
    expect(created.shopId).toBe(seed.shopId);
    expect(Number(created.costPrice)).toBe(55);

    const del = await app.request("/api/shop-products/sp2", { method: "DELETE", headers: h });
    expect(del.status).toBe(200);
    expect(((await del.json()) as { softDeleted: boolean }).softDeleted).toBe(true);
    const deleted = await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: "sp2" } });
    expect(deleted.deletedAt).toBeInstanceOf(Date);
    expect(deleted.isEnabled).toBe(false);
  });

  it("strips costPrice from every shop-product object returned to STAFF", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    const staffH = authHeaders(await tokenFor("staff@test.local"));
    const ownerH = authHeaders(await tokenFor("owner@test.local"));

    const staffList = (await (await app.request("/api/shop-products?limit=100", { headers: staffH })).json()) as ListBody;
    expect(staffList.shopProducts).toHaveLength(3);
    for (const p of staffList.shopProducts) expect(p).not.toHaveProperty("costPrice");

    const ownerList = (await (await app.request("/api/shop-products?limit=100", { headers: ownerH })).json()) as ListBody;
    for (const p of ownerList.shopProducts) expect(p).toHaveProperty("costPrice");

    const patched = (await (await app.request("/api/shop-products/sp2", {
      method: "PATCH",
      headers: staffH,
      body: JSON.stringify({ isEnabled: false }),
    })).json()) as OneBody;
    expect(patched.shopProduct).not.toHaveProperty("costPrice");

    const adjusted = (await (await app.request("/api/shop-products/sp2/stock", {
      method: "POST",
      headers: staffH,
      body: JSON.stringify({ delta: 2 }),
    })).json()) as OneBody;
    expect(adjusted.shopProduct).not.toHaveProperty("costPrice");
  });

  it("?stock=low returns only rows at or below their own threshold", async () => {
    const p = testPrisma();
    await p.shopProduct.update({ where: { id: "sp1" }, data: { stockQuantity: 5, lowStockThreshold: 5 } });
    await p.shopProduct.update({ where: { id: "sp2" }, data: { stockQuantity: 6, lowStockThreshold: 5 } });
    await p.shopProduct.update({ where: { id: "sp3" }, data: { stockQuantity: 100, lowStockThreshold: 200 } });
    const h = authHeaders(await tokenFor("owner@test.local"));

    const res = await app.request("/api/shop-products?stock=low&limit=100", { headers: h });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListBody;
    expect(body.shopProducts.map((x) => x.id)).toEqual(["sp1", "sp3"]);
    expect(body.total).toBe(2);

    const paged = (await (await app.request("/api/shop-products?stock=low&limit=1&page=2", { headers: h })).json()) as ListBody;
    expect(paged.shopProducts.map((x) => x.id)).toEqual(["sp3"]);
    expect(paged.total).toBe(2);
  });

  it("rejects a zero delta and any delta that would make stock negative", async () => {
    const h = authHeaders(await tokenFor("owner@test.local"));
    for (const delta of [0, -101, "abc"]) {
      const res = await app.request("/api/shop-products/sp1/stock", {
        method: "POST",
        headers: h,
        body: JSON.stringify({ delta }),
      });
      expect(res.status, `delta ${String(delta)}`).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION");
    }
    const empty = await app.request("/api/shop-products/sp1/stock", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ delta: -100 }),
    });
    expect(empty.status).toBe(200);
    expect(Number(((await empty.json()) as OneBody).shopProduct.stockQuantity)).toBe(0);

    const below = await app.request("/api/shop-products/sp1/stock", {
      method: "POST",
      headers: h,
      body: JSON.stringify({ delta: -1 }),
    });
    expect(below.status).toBe(400);
    expect(Number((await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(0);
  });

  it("opens a low-stock alert on a downward crossing and resolves it crossing up", async () => {
    await testPrisma().shopProduct.update({ where: { id: "sp1" }, data: { stockQuantity: 6, lowStockThreshold: 5 } });
    const h = authHeaders(await tokenFor("owner@test.local"));
    const delta = async (amount: number): Promise<number> => {
      const res = await app.request("/api/shop-products/sp1/stock", {
        method: "POST",
        headers: h,
        body: JSON.stringify({ delta: amount }),
      });
      expect(res.status).toBe(200);
      return Number(((await res.json()) as OneBody).shopProduct.stockQuantity);
    };

    expect(await delta(-1)).toBe(5);
    const alerts = await testPrisma().stockAlert.findMany({ where: { shopProductId: "sp1" } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ shopId: seed.shopId, nameSnapshot: "Test Prod 1", unit: "pcs", resolvedAt: null });
    expect(Number(alerts[0]!.stockQuantity)).toBe(5);
    expect(Number(alerts[0]!.threshold)).toBe(5);

    expect(await delta(-1)).toBe(4);
    expect(await testPrisma().stockAlert.count({ where: { shopProductId: "sp1" } })).toBe(1);

    expect(await delta(2)).toBe(6);
    const resolved = await testPrisma().stockAlert.findUniqueOrThrow({ where: { id: alerts[0]!.id } });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
  });

  it("encodes a threshold-only edit on the new threshold's scale", async () => {
    await testPrisma().shopProduct.update({ where: { id: "sp1" }, data: { stockQuantity: 6, lowStockThreshold: 5 } });
    const h = authHeaders(await tokenFor("owner@test.local"));
    const patch = async (lowStockThreshold: number): Promise<void> => {
      const res = await app.request("/api/shop-products/sp1", {
        method: "PATCH",
        headers: h,
        body: JSON.stringify({ lowStockThreshold }),
      });
      expect(res.status).toBe(200);
      expect(Number(((await res.json()) as OneBody).shopProduct.lowStockThreshold)).toBe(lowStockThreshold);
    };

    await patch(10);
    const opened = await testPrisma().stockAlert.findMany({ where: { shopProductId: "sp1" } });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ shopId: seed.shopId, resolvedAt: null });
    expect(Number(opened[0]!.stockQuantity)).toBe(6);
    expect(Number(opened[0]!.threshold)).toBe(10);
    expect(Number((await testPrisma().shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(6);

    await patch(4);
    const resolved = await testPrisma().stockAlert.findUniqueOrThrow({ where: { id: opened[0]!.id } });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
  });

  it("lets SUPER_ADMIN read through x-shop-id but never write shop stock", async () => {
    const p = testPrisma();
    await p.shop.create({ data: { id: "shop_other", code: "GB-OTHER", name: "Other Shop" } });
    await p.masterProduct.create({ data: { id: "mp_other", name: "Other Prod", category: "Test", unit: "pcs", isActive: true } });
    await p.shopProduct.create({
      data: {
        id: "sp_other",
        shopId: "shop_other",
        masterProductId: "mp_other",
        isEnabled: true,
        stockQuantity: 3,
        lowStockThreshold: 5,
        costPrice: 1,
      },
    });

    const h = authHeaders(await tokenFor("super@test.local"), { "x-shop-id": seed.shopId });
    const scoped = (await (await app.request("/api/shop-products?limit=100", { headers: h })).json()) as ListBody;
    expect(scoped.shopProducts.map((x) => x.id).sort()).toEqual(["sp1", "sp2", "sp3"]);
    expect(scoped.shopProducts[0]).toHaveProperty("costPrice");

    const all = (await (await app.request("/api/shop-products?limit=100", {
      headers: authHeaders(await tokenFor("super@test.local")),
    })).json()) as ListBody;
    expect(all.shopProducts.map((x) => x.id)).toContain("sp_other");

    const writes: Array<{ path: string; method: string; body?: string }> = [
      { path: "/api/shop-products/sp1", method: "PATCH", body: JSON.stringify({ isEnabled: false }) },
      { path: "/api/shop-products", method: "POST", body: JSON.stringify({ masterProductId: "mp1" }) },
      { path: "/api/shop-products/sp1/stock", method: "POST", body: JSON.stringify({ delta: 1 }) },
      { path: "/api/shop-products/sp1", method: "DELETE" },
    ];
    for (const { path, method, body } of writes) {
      const res = await app.request(path, { method, headers: h, body });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it("GET /meta reports exact scoped totals, low/out counts and sorted categories", async () => {
    const p = testPrisma();
    await p.shopProduct.update({ where: { id: "sp1" }, data: { stockQuantity: 3 } }); // below threshold 5
    await p.shopProduct.update({ where: { id: "sp2" }, data: { stockQuantity: 0 } }); // out of stock
    await p.masterProduct.update({ where: { id: "mp1" }, data: { category: "Snacks" } });
    await p.masterProduct.update({ where: { id: "mp2" }, data: { category: "Beverages" } });
    // Disabled and soft-deleted rows must not affect counts or categories.
    await p.masterProduct.create({
      data: { id: "mp_disabled", name: "Disabled", category: "AAA Disabled", unit: "pcs", isActive: true },
    });
    await p.shopProduct.create({
      data: {
        id: "sp_disabled",
        shopId: seed.shopId,
        masterProductId: "mp_disabled",
        isEnabled: false,
        stockQuantity: 0,
        lowStockThreshold: 5,
        costPrice: 1,
      },
    });
    await p.masterProduct.create({
      data: { id: "mp_deleted", name: "Deleted", category: "ZZZ Deleted", unit: "pcs", isActive: true },
    });
    await p.shopProduct.create({
      data: {
        id: "sp_deleted",
        shopId: seed.shopId,
        masterProductId: "mp_deleted",
        isEnabled: true,
        stockQuantity: 0,
        lowStockThreshold: 5,
        costPrice: 1,
        deletedAt: new Date(),
      },
    });

    const res = await app.request("/api/shop-products/meta", { headers: authHeaders(await tokenFor("owner@test.local")) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["categories", "low", "out", "total"]);
    expect(body).toEqual({ total: 3, low: 2, out: 1, categories: ["Beverages", "Snacks", "Test"] });
  });

  it("GET /meta requires inventory access and stays inside the JWT shop", async () => {
    const denied = await app.request("/api/shop-products/meta", { headers: authHeaders(await tokenFor("staff@test.local")) });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe("FORBIDDEN");

    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    const h = authHeaders(await tokenFor("staff@test.local"));
    const ok = await app.request("/api/shop-products/meta", { headers: h });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ total: 3, low: 0, out: 0, categories: ["Test"] });

    // A query-string shopId must never widen the shop scope.
    const p = testPrisma();
    await p.shop.create({ data: { id: "shop_other", code: "GB-OTHER", name: "Other Shop" } });
    await p.masterProduct.create({
      data: { id: "mp_other", name: "Other Prod", category: "Other", unit: "pcs", isActive: true },
    });
    await p.shopProduct.create({
      data: {
        id: "sp_other",
        shopId: "shop_other",
        masterProductId: "mp_other",
        isEnabled: true,
        stockQuantity: 0,
        lowStockThreshold: 5,
        costPrice: 1,
      },
    });
    const widened = await app.request("/api/shop-products/meta?shopId=shop_other", { headers: h });
    expect(widened.status).toBe(200);
    expect(await widened.json()).toEqual({ total: 3, low: 0, out: 0, categories: ["Test"] });
  });
});
