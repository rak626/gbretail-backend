import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Role } from "@prisma/client";
import { authHeaders, login, testApp } from "../helpers/auth.js";
import { closeTestPrisma, seedShop, testPrisma, truncateAll, type Seed } from "../helpers/db.js";
import { hashPassword } from "../../src/lib/auth.js";

const OTHER_SHOP_ID = "shop_other_alert";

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
  // 6 > threshold 5, so selling one unit crosses into low stock.
  await testPrisma().shopProduct.update({
    where: { id: seed.shopProductIds[0]! },
    data: { stockQuantity: 6, lowStockThreshold: 5 },
  });
});

function checkout(token: string, item: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return app.request("/api/orders", {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({
      items: [{ name: "Test Prod 1", price: 100, unit: "pcs", quantity: 1, lineTotal: 100, ...item }],
      total: 100,
      paymentMethod: "cash",
      ...extra,
    }),
  });
}

describe("checkout low-stock alerts", () => {
  it("creates one alert on the crossing, none while still low, and resolves it on void", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const p = testPrisma();

    const first = await checkout(token, { shopProductId: seed.shopProductIds[0] });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { order: { id: string }; lowStockWarnings: unknown[] };
    // Warnings stay warn-only: sales are never blocked on low stock.
    expect(firstBody.lowStockWarnings).toEqual([
      { productId: "sp1", name: "Test Prod 1", stockQuantity: 5, lowStockThreshold: 5, unit: "pcs" },
    ]);
    const alerts = await p.stockAlert.findMany({ where: { shopId: seed.shopId } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      shopId: seed.shopId,
      shopProductId: "sp1",
      nameSnapshot: "Test Prod 1",
      unit: "pcs",
      resolvedAt: null,
    });
    expect(Number(alerts[0]!.stockQuantity)).toBe(5);
    expect(Number(alerts[0]!.threshold)).toBe(5);

    const second = await checkout(token, { shopProductId: "sp1" });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as { order: { id: string }; lowStockWarnings: unknown[] };
    expect(secondBody.lowStockWarnings).toHaveLength(1);
    expect(await p.stockAlert.count({ where: { shopId: seed.shopId, shopProductId: "sp1" } })).toBe(1);

    // Both bills must be voided for stock to climb back above the threshold.
    for (const id of [firstBody.order.id, secondBody.order.id]) {
      const del = await app.request(`/api/orders/${id}`, { method: "DELETE", headers: authHeaders(token) });
      expect(del.status).toBe(200);
    }
    const resolved = await p.stockAlert.findUniqueOrThrow({ where: { id: alerts[0]!.id } });
    expect(resolved.resolvedAt).not.toBeNull();
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(6);
  });

  it("rejects a line that carries only a legacy productId", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    for (const productId of ["ptest1", "does-not-exist"]) {
      const res = await checkout(token, { productId });
      expect(res.status, productId).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("VALIDATION");
    }
    expect(await testPrisma().order.count()).toBe(0);
    expect(await testPrisma().stockAlert.count()).toBe(0);
  });

  it("stamps the alert with the ordering shop's ID", async () => {
    const p = testPrisma();
    await p.shop.create({ data: { id: OTHER_SHOP_ID, code: "GB-OTHER-ALERT", name: "Other Shop" } });
    await p.masterProduct.create({
      data: { id: "mp_other_alert", name: "Other Prod", category: "Test", unit: "pcs", basePrice: 100, ratePerKg: null, isActive: true },
    });
    await p.shopProduct.create({
      data: {
        id: "sp_other_alert",
        shopId: OTHER_SHOP_ID,
        masterProductId: "mp_other_alert",
        isEnabled: true,
        shopPrice: 100,
        costPrice: 50,
        stockQuantity: 6,
        lowStockThreshold: 5,
      },
    });
    await p.user.create({
      data: {
        email: "super-alert@test.local",
        name: "Super",
        passwordHash: await hashPassword("superpass1"),
        role: Role.SUPER_ADMIN,
        shopId: null,
      },
    });
    const token = await login(app, "super-alert@test.local", "superpass1");

    const res = await checkout(token, { shopProductId: "sp_other_alert" }, { shopId: OTHER_SHOP_ID });
    expect(res.status).toBe(201);
    const alerts = await p.stockAlert.findMany();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.shopId).toBe(OTHER_SHOP_ID);
    expect(alerts[0]!.shopProductId).toBe("sp_other_alert");
  });
});
