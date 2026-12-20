import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Role } from "@prisma/client";
import { testApp, login, authHeaders } from "../helpers/auth.js";
import { truncateAll, seedShop, testPrisma, closeTestPrisma, type Seed } from "../helpers/db.js";
import { hashPassword } from "../../src/lib/auth.js";

let app: ReturnType<typeof testApp>;
let seed: Seed;
let orderId: string;

beforeAll(() => {
  app = testApp();
});

afterAll(async () => {
  await closeTestPrisma();
});

beforeEach(async () => {
  await truncateAll();
  seed = await seedShop();
  const p = testPrisma();
  const passwordHash = await hashPassword("onlinepass1");
  await p.user.create({
    data: { email: "super@test.local", name: "Super", passwordHash: await hashPassword("superpass1"), role: Role.SUPER_ADMIN, shopId: null },
  });
  await p.user.create({
    data: { email: "online-owner@test.local", name: "Online Owner", passwordHash, role: Role.ONLINE_OWNER, shopId: null },
  });
  await p.user.create({
    data: { email: "online-staff@test.local", name: "Online Staff", passwordHash, role: Role.ONLINE_STAFF, shopId: null },
  });
  const buyer = await p.onlineUser.create({
    data: { name: "Web Buyer", phone: "9876500100", email: "buyer@test.local", passwordHash: "x" },
  });
  const order = await p.onlineOrder.create({
    data: {
      orderNumber: "WEB-TEST-1",
      shopId: seed.shopId,
      onlineUserId: buyer.id,
      status: "pending",
      fulfilment: "pickup",
      subtotal: 100,
      total: 100,
      paymentMethod: "cod",
    },
  });
  orderId = order.id;
});

const asSuper = async () => authHeaders(await login(app, "super@test.local", "superpass1"));
const asOwner = async () => authHeaders(await login(app, "online-owner@test.local", "onlinepass1"));
const asStaff = async () => authHeaders(await login(app, "online-staff@test.local", "onlinepass1"));

describe("online admin permissions", () => {
  it("lets the online owner and the platform admin write brand settings", async () => {
    for (const headers of [await asOwner(), await asSuper()]) {
      const res = await app.request("/api/online/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ deliveryFee: 25 }),
      });
      expect(res.status).toBe(200);
      expect(Number(((await res.json()) as any).setting.deliveryFee)).toBe(25);
    }
  });

  it("keeps online staff read-only for settings", async () => {
    const res = await app.request("/api/online/settings", {
      method: "PATCH",
      headers: await asStaff(),
      body: JSON.stringify({ deliveryFee: 25 }),
    });
    expect(res.status).toBe(403);
  });

  it("lets the platform admin edit the brand catalog and manage online accounts from users", async () => {
    const headers = await asSuper();
    const listing = await app.request("/api/online/listings/ol1", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ price: 110 }),
    });
    expect(listing.status).toBe(200);
    expect(Number(((await listing.json()) as any).listing.price)).toBe(110);

    const created = await app.request("/api/users", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Web Packer", email: "packer@test.local", password: "packerpass1", role: "ONLINE_STAFF" }),
    });
    expect(created.status).toBe(201);
    const createdUser = ((await created.json()) as any).user;
    expect(createdUser.role).toBe("ONLINE_STAFF");
    expect(createdUser.shopId).toBeNull();

    // The online-specific team API was retired; /users is the only place.
    expect((await app.request("/api/online/staff", { headers })).status).toBe(404);
  });

  it("keeps online staff read-only for the catalog", async () => {
    const headers = await asStaff();
    const listing = await app.request("/api/online/listings/ol1", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ price: 110 }),
    });
    expect(listing.status).toBe(403);
  });

  it("lets the online team and the platform admin work the order queue", async () => {
    for (const headers of [await asOwner(), await asStaff(), await asSuper()]) {
      expect((await app.request("/api/online/orders", { headers })).status).toBe(200);
    }

    // Whoever acts is recorded as the handler, including the platform admin.
    const superPatch = await app.request(`/api/online/orders/${orderId}/status`, {
      method: "PATCH",
      headers: await asSuper(),
      body: JSON.stringify({ status: "confirmed" }),
    });
    expect(superPatch.status).toBe(200);
    expect(((await superPatch.json()) as any).order.handledByUser?.name).toBe("Super");

    const secondBuyer = await testPrisma().onlineUser.create({
      data: { name: "Second Buyer", phone: "9876500101", email: "buyer3@test.local", passwordHash: "x" },
    });
    const second = await testPrisma().onlineOrder.create({
      data: {
        orderNumber: "WEB-TEST-2",
        shopId: seed.shopId,
        onlineUserId: secondBuyer.id,
        status: "pending",
        fulfilment: "pickup",
        subtotal: 50,
        total: 50,
        paymentMethod: "cod",
      },
    });
    const ownerPatch = await app.request(`/api/online/orders/${second.id}/status`, {
      method: "PATCH",
      headers: await asOwner(),
      body: JSON.stringify({ status: "confirmed" }),
    });
    expect(ownerPatch.status).toBe(200);
    expect(((await ownerPatch.json()) as any).order.handledByUser?.name).toBe("Online Owner");
  });

  it("returns catalog counts, categories and storefront stock", async () => {
    const res = await app.request("/api/online/listings", { headers: await asOwner() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.fulfilmentShopId).toBe(seed.shopId);
    expect(body.counts).toEqual({ total: 3, enabled: 3, inStock: 3, outOfStock: 0 });
    expect(body.categories).toEqual(["Test"]);
    expect(body.listings).toHaveLength(3);
    for (const listing of body.listings) {
      expect(listing.stock).toMatchObject({ shopProductId: expect.any(String), stockQuantity: 100 });
    }
  });

  it("lists brand online customers with their order totals", async () => {
    const p = testPrisma();
    const buyer = await p.onlineUser.create({
      data: { name: "Web Buyer", phone: "9876500999", email: "buyer2@online.test", passwordHash: "x" },
    });
    await p.onlineOrder.create({
      data: {
        orderNumber: "WEB-TEST-3",
        shopId: seed.shopId,
        onlineUserId: buyer.id,
        status: "delivered",
        fulfilment: "pickup",
        subtotal: 80,
        total: 80,
        paymentMethod: "cod",
      },
    });

    const res = await app.request("/api/online/customers?search=9876500999", { headers: await asOwner() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.customers).toHaveLength(1);
    expect(body.customers[0]).toMatchObject({ name: "Web Buyer", orderCount: 1, totalSpent: 80 });
  });

  it("keeps online analytics on online orders only", async () => {
    const res = await app.request("/api/online/analytics?days=30", { headers: await asOwner() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.summary.orders).toBe(1);
    expect(body.summary.revenue).toBe(100);
    expect(body.daily).toHaveLength(30);
  });
});
