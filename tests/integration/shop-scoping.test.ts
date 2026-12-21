import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { testApp, login, authHeaders } from "../helpers/auth.js";
import { truncateAll, seedShop, closeTestPrisma, testPrisma } from "../helpers/db.js";

let app: ReturnType<typeof testApp>;

beforeAll(() => {
  app = testApp();
});
afterAll(async () => {
  await closeTestPrisma();
});
beforeEach(async () => {
  await truncateAll();
  await seedShop();
});

describe("shop scoping", () => {
  it("staff ?shopId=evil is ignored (still own shop)", async () => {
    // No inventory grant: billing reads must still be shop-scoped.
    const token = await login(app, "staff@test.local", "staffpass1");
    const res = await app.request("/api/shop-products?shopId=other-shop&limit=5", { headers: authHeaders(token) });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.shopProducts.length).toBeGreaterThan(0);
    for (const p of data.shopProducts) expect(p.shopId).toBe("shop_test");
  });

  it("staff cannot read another shop's order", async () => {
    const owner = await login(app, "owner@test.local", "ownerpass1");
    // second shop + order
    const p = testPrisma();
    const shop2 = await p.shop.create({ data: { id: "shop_other", code: "GB-OTHER", name: "Other" } });
    await p.shopOrderSeq.create({ data: { shopId: shop2.id, lastNo: 0 } });
    const master = await p.masterProduct.create({
      data: { id: "mpother", name: "OP", category: "T", unit: "pcs", basePrice: 10, isActive: true },
    });
    const prod = await p.shopProduct.create({
      data: {
        id: "spother", shopId: shop2.id, masterProductId: master.id,
        shopPrice: 10, costPrice: 7, stockQuantity: 10,
      },
    });
    const order = await p.order.create({
      data: { orderNumber: "ORD-OTHER-1", shopId: shop2.id, total: 10, discount: 0, paymentMethod: "cash" as any, items: { create: [{ name: "OP", price: 10, unit: "pcs", quantity: 1, lineTotal: 10 }] } },
    });
    void prod;
    const staff = await login(app, "staff@test.local", "staffpass1");
    const res = await app.request(`/api/orders/${order.id}`, { headers: authHeaders(staff) });
    expect(res.status).toBe(403);
    void owner;
  });

  it("super can impersonate via x-shop-id", async () => {
    const p = testPrisma();
    const { hashPassword } = await import("../../src/lib/auth.js");
    await p.user.create({
      data: { email: "super2@test.local", name: "S", passwordHash: await hashPassword("superpass1"), role: "SUPER_ADMIN" as any, shopId: null },
    });
    const superToken = await login(app, "super2@test.local", "superpass1");
    const res = await app.request("/api/shop-products?limit=2", {
      headers: { ...authHeaders(superToken), "x-shop-id": "shop_test" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).shopProducts.length).toBeGreaterThan(0);
  });

  it("super lists orders across shops and filters by shop and date", async () => {
    const p = testPrisma();
    const { hashPassword } = await import("../../src/lib/auth.js");
    await p.user.create({
      data: { email: "super3@test.local", name: "S3", passwordHash: await hashPassword("superpass1"), role: "SUPER_ADMIN" as any, shopId: null },
    });
    const headers = authHeaders(await login(app, "super3@test.local", "superpass1"));

    await p.shop.create({ data: { id: "shop_other", code: "GB-OTHER", name: "Other" } });
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const o1 = await p.order.create({ data: { orderNumber: "ORD-SUPER-1", shopId: "shop_test", total: 10, paymentMethod: "cash", createdAt: today } });
    const o2 = await p.order.create({ data: { orderNumber: "ORD-SUPER-2", shopId: "shop_other", total: 20, paymentMethod: "cash", createdAt: yesterday } });

    const all = await app.request("/api/orders?limit=100", { headers });
    expect(all.status).toBe(200);
    const allIds = ((await all.json()) as any).orders.map((o: any) => o.id);
    expect(allIds).toEqual(expect.arrayContaining([o1.id, o2.id]));

    const other = await app.request("/api/orders?shopId=shop_other&limit=100", { headers });
    expect(((await other.json()) as any).orders.map((o: any) => o.id)).toEqual([o2.id]);

    const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const todayOnly = await app.request(`/api/orders?from=${fmt(today)}&to=${fmt(today)}&limit=100`, { headers });
    const todayIds = ((await todayOnly.json()) as any).orders.map((o: any) => o.id);
    expect(todayIds).toContain(o1.id);
    expect(todayIds).not.toContain(o2.id);
  });
});
