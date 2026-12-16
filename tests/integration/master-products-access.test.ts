import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Role } from "@prisma/client";
import { testApp, login, authHeaders } from "../helpers/auth.js";
import { truncateAll, seedShop, testPrisma, closeTestPrisma, type Seed } from "../helpers/db.js";
import { hashPassword } from "../../src/lib/auth.js";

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
  const p = testPrisma();
  await p.user.create({
    data: {
      email: "super@test.local",
      name: "Super",
      passwordHash: await hashPassword("superpass1"),
      role: Role.SUPER_ADMIN,
      shopId: null,
    },
  });
  // Shop users must never see disabled or soft-deleted master products.
  await p.masterProduct.create({
    data: { id: "mp_inactive", name: "Inactive", category: "Test", isActive: false, unit: "pcs" },
  });
  await p.masterProduct.create({
    data: { id: "mp_deleted", name: "Deleted", category: "Test", isActive: true, deletedAt: new Date(), unit: "pcs" },
  });
});

type MasterList = {
  masterProducts: Array<{ id: string }>;
  total: number;
  page: number;
  limit: number;
};

describe("master catalog access", () => {
  it("owner reads only active, non-deleted master products", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const res = await app.request("/api/master-products?limit=100", { headers: authHeaders(token) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as MasterList;
    expect(body.masterProducts.map((p) => p.id).sort()).toEqual(["mp1", "mp2", "mp3"]);
    expect(body).toMatchObject({ total: 3, page: 1, limit: 100 });
  });

  it("owner cannot expose inactive products with ?isActive=false", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const res = await app.request("/api/master-products?isActive=false", { headers: authHeaders(token) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as MasterList;
    // The param is ignored for shop roles: still only the active products.
    expect(body.masterProducts.map((p) => p.id).sort()).toEqual(["mp1", "mp2", "mp3"]);
    expect(body.total).toBe(3);
  });

  it("staff with canManageInventory reads only active, non-deleted master products", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    const token = await login(app, "staff@test.local", "staffpass1");
    const res = await app.request("/api/master-products?limit=100", { headers: authHeaders(token) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as MasterList;
    expect(body.masterProducts.map((p) => p.id).sort()).toEqual(["mp1", "mp2", "mp3"]);
    expect(body.total).toBe(3);
  });

  it("staff without canManageInventory gets 403", async () => {
    const token = await login(app, "staff@test.local", "staffpass1");
    const res = await app.request("/api/master-products", { headers: authHeaders(token) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("FORBIDDEN");
  });

  it("owner cannot write the master catalog", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const res = await app.request("/api/master-products", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ name: "Owner Product", category: "Test" }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("FORBIDDEN");
  });

  it("shop roles cannot patch, delete or batch-import master products", async () => {
    await testPrisma().user.update({ where: { id: seed.staffId }, data: { canManageInventory: true } });
    const tokens = [
      await login(app, "owner@test.local", "ownerpass1"),
      await login(app, "staff@test.local", "staffpass1"),
    ];
    for (const token of tokens) {
      const patch = await app.request("/api/master-products/mp1", {
        method: "PATCH",
        headers: authHeaders(token),
        body: JSON.stringify({ name: "Hacked" }),
      });
      expect(patch.status).toBe(403);
      const del = await app.request("/api/master-products/mp1", { method: "DELETE", headers: authHeaders(token) });
      expect(del.status).toBe(403);
      const batch = await app.request("/api/master-products/batch", {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ items: [{ name: "Hacked", category: "Test" }] }),
      });
      expect(batch.status).toBe(403);
    }
    expect((await testPrisma().masterProduct.findUniqueOrThrow({ where: { id: "mp1" } })).name).toBe("Test Prod 1");
  });

  it("shop readers can fetch an active product by id but not an inactive one", async () => {
    const token = await login(app, "owner@test.local", "ownerpass1");
    const ok = await app.request("/api/master-products/mp1", { headers: authHeaders(token) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { masterProduct: { id: string } }).masterProduct.id).toBe("mp1");
    const hidden = await app.request("/api/master-products/mp_inactive", { headers: authHeaders(token) });
    expect(hidden.status).toBe(404);
  });

  it("super admin still reads all non-deleted products and can create", async () => {
    const token = await login(app, "super@test.local", "superpass1");
    const listRes = await app.request("/api/master-products?limit=100", { headers: authHeaders(token) });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as MasterList;
    expect(list.masterProducts.map((p) => p.id).sort()).toEqual(["mp1", "mp2", "mp3", "mp_inactive"]);
    expect(list.total).toBe(4);

    const createRes = await app.request("/api/master-products", {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({ name: "Platform Product", category: "Test" }),
    });
    expect(createRes.status).toBe(201);
    expect(((await createRes.json()) as { masterProduct: { name: string } }).masterProduct.name).toBe("Platform Product");
  });

  it("super admin can create and patch ratePerKg with basePrice-style validation", async () => {
    const token = await login(app, "super@test.local", "superpass1");
    const p = testPrisma();
    const headers = authHeaders(token);

    const create = await app.request("/api/master-products", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Weighted Product", category: "Test", unit: "kg", basePrice: 100, ratePerKg: 72.5 }),
    });
    expect(create.status).toBe(201);
    const created = ((await create.json()) as { masterProduct: { id: string; basePrice: number | null; ratePerKg: number | null } }).masterProduct;
    expect(Number(created.basePrice)).toBe(100);
    expect(Number(created.ratePerKg)).toBe(72.5);
    expect(Number((await p.masterProduct.findUniqueOrThrow({ where: { id: created.id } })).ratePerKg)).toBe(72.5);

    const patch = await app.request(`/api/master-products/${created.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ ratePerKg: 80 }),
    });
    expect(patch.status).toBe(200);
    expect(Number(((await patch.json()) as { masterProduct: { ratePerKg: number | null } }).masterProduct.ratePerKg)).toBe(80);

    const clear = await app.request(`/api/master-products/${created.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ ratePerKg: "" }),
    });
    expect(clear.status).toBe(200);
    expect(((await clear.json()) as { masterProduct: { ratePerKg: number | null } }).masterProduct.ratePerKg).toBeNull();

    const bad = await app.request(`/api/master-products/${created.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ ratePerKg: "not-a-number" }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code: string }).code).toBe("VALIDATION");
  });
});
