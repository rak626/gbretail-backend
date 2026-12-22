import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { testApp, login, authHeaders } from "../helpers/auth.js";
import { truncateAll, seedShop, testPrisma, closeTestPrisma } from "../helpers/db.js";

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

async function listOrderNumbers(token: string, qs: string): Promise<string[]> {
  const r = await app.request(`/api/orders?${qs}`, { headers: authHeaders(token) });
  expect(r.status).toBe(200);
  const body = (await r.json()) as any;
  return (body.orders as any[]).map((o) => o.orderNumber);
}

describe("GET /api/orders pickup phone search", () => {
  it("finds an online pickup order by its deliveryPhone snapshot (no linked customer)", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    await testPrisma().order.create({
      data: {
        orderNumber: "ORD-PICK-1001", shopId: "shop_test", channel: "online",
        fulfilment: "pickup", status: "pending", total: 376, paymentMethod: "cash",
        deliveryPhone: "9876500111",
      },
    });

    const found = await listOrderNumbers(token, "channel=online&customer=9876500111");
    expect(found).toContain("ORD-PICK-1001");
  });

  it("finds an online pickup order by the linked customer's phone", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const customer = await testPrisma().customer.create({
      data: { shopId: "shop_test", name: "Pickup Person", phone: "9123456789" },
    });
    await testPrisma().order.create({
      data: {
        orderNumber: "ORD-PICK-1002", shopId: "shop_test", channel: "online",
        fulfilment: "pickup", status: "confirmed", total: 164, paymentMethod: "cash",
        customerId: customer.id, deliveryPhone: null,
      },
    });

    const found = await listOrderNumbers(token, "channel=online&customer=9123456789");
    expect(found).toContain("ORD-PICK-1002");
  });

  it("status-scoped pickup search excludes already-delivered orders", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const base = {
      shopId: "shop_test", channel: "online" as const, fulfilment: "pickup" as const,
      total: 100, paymentMethod: "cash" as const, deliveryPhone: "9876500222",
    };
    await testPrisma().order.create({
      data: { ...base, orderNumber: "ORD-PICK-1003", status: "pending" },
    });
    await testPrisma().order.create({
      data: { ...base, orderNumber: "ORD-PICK-1004", status: "delivered" },
    });

    const found = await listOrderNumbers(token, "channel=online&customer=9876500222&status=pending");
    expect(found).toContain("ORD-PICK-1003");
    expect(found).not.toContain("ORD-PICK-1004");
  });
});
