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
  const order = await p.order.create({
    data: { orderNumber: "WEB-TEST-1", shopId: seed.shopId, total: 100, channel: "online", status: "pending", paymentMethod: "cash" },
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

  it("lets the platform admin edit the brand catalog and team", async () => {
    const headers = await asSuper();
    const listing = await app.request("/api/online/listings/ol1", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ price: 110 }),
    });
    expect(listing.status).toBe(200);
    expect(Number(((await listing.json()) as any).listing.price)).toBe(110);

    const team = await app.request("/api/online/staff", { headers });
    expect(team.status).toBe(200);

    const created = await app.request("/api/online/staff", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Web Packer", email: "packer@test.local", password: "packerpass1" }),
    });
    expect(created.status).toBe(201);
    expect(((await created.json()) as any).staff.role).toBe("ONLINE_STAFF");
  });

  it("keeps online staff read-only for catalog and team", async () => {
    const headers = await asStaff();
    const listing = await app.request("/api/online/listings/ol1", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ price: 110 }),
    });
    expect(listing.status).toBe(403);
    expect((await app.request("/api/online/staff", { headers })).status).toBe(403);
  });

  it("shows the order queue to the online team but never to the platform admin", async () => {
    expect((await app.request("/api/online/orders", { headers: await asOwner() })).status).toBe(200);
    expect((await app.request("/api/online/orders", { headers: await asStaff() })).status).toBe(200);
    expect((await app.request("/api/online/orders", { headers: await asSuper() })).status).toBe(403);

    const patch = await app.request(`/api/online/orders/${orderId}/status`, {
      method: "PATCH",
      headers: await asSuper(),
      body: JSON.stringify({ status: "confirmed" }),
    });
    expect(patch.status).toBe(403);
    const row = await testPrisma().order.findUniqueOrThrow({ where: { id: orderId } });
    expect(row.status).toBe("pending");

    const ownerPatch = await app.request(`/api/online/orders/${orderId}/status`, {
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
});
