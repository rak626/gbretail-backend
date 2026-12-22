import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { testApp, login, authHeaders } from "../helpers/auth.js";
import { truncateAll, seedShop, closeTestPrisma } from "../helpers/db.js";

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

describe("per-shop GST config + order round-off", () => {
  it("owner can set gstEnabled/gstRate; rate above 28 is rejected", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const ok = await app.request("/api/shops/shop_test", {
      method: "PATCH",
      headers: authHeaders(token),
      body: JSON.stringify({ gstEnabled: true, gstRate: 12.5 }),
    });
    expect(ok.status).toBe(200);
    const shop = ((await ok.json()) as any).shop;
    expect(shop.gstEnabled).toBe(true);
    expect(Number(shop.gstRate)).toBe(12.5);

    const bad = await app.request("/api/shops/shop_test", {
      method: "PATCH",
      headers: authHeaders(token),
      body: JSON.stringify({ gstRate: 29 }),
    });
    expect(bad.status).toBe(400);
  });

  it("rounds the payable total to the nearest rupee and stores roundOff", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const r = await app.request("/api/orders", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({
        items: [{ shopProductId: "sp1", name: "Test Prod 1", price: 100.4, unit: "pcs", quantity: 1, lineTotal: 100.4 }],
        total: 100.4,
        roundOff: -0.4,
        paymentMethod: "cash",
      }),
    });
    expect(r.status).toBe(201);
    const order = ((await r.json()) as any).order;
    expect(Number(order.total)).toBe(100);
    expect(Number(order.roundOff)).toBe(-0.4);
  });

  it("rejects a client roundOff that disagrees with the derived value", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const r = await app.request("/api/orders", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({
        items: [{ shopProductId: "sp1", name: "Test Prod 1", price: 100.4, unit: "pcs", quantity: 1, lineTotal: 100.4 }],
        total: 100.4,
        roundOff: 0.4,
        paymentMethod: "cash",
      }),
    });
    expect(r.status).toBe(400);
  });

  it("split tender must cover the rounded payable total", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const body = (cash: number, upi: number) =>
      JSON.stringify({
        items: [{ shopProductId: "sp1", name: "Test Prod 1", price: 100.6, unit: "pcs", quantity: 1, lineTotal: 100.6 }],
        total: 100.6,
        roundOff: 0.4,
        paymentMethod: "split",
        splitCash: cash,
        splitUpi: upi,
      });
    const bad = await app.request("/api/orders", {
      method: "POST",
      headers: authHeaders(token),
      body: body(60, 40.6),
    });
    expect(bad.status).toBe(400);
    const ok = await app.request("/api/orders", {
      method: "POST",
      headers: authHeaders(token),
      body: body(60, 41),
    });
    expect(ok.status).toBe(201);
    const order = ((await ok.json()) as any).order;
    expect(Number(order.total)).toBe(101);
    expect(Number(order.roundOff)).toBe(0.4);
  });
});
