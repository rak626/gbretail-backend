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
  const p = testPrisma();
  await p.shop.update({ where: { id: "shop_test" }, data: { city: "TestCity", isOnlineEnabled: true } });
  await p.shopProduct.update({ where: { id: "sp1" }, data: { isOnline: true, onlinePrice: 120 } });
});

async function registerGlobal(
  overrides: Record<string, string> = {},
  phone = "9876543210",
  email = "buyer@online.test"
) {
  const res = await app.request("/api/store/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Online Buyer", phone, email, password: "buyerpass1", ...overrides }),
  });
  return res;
}

describe("storefront (global online identity on core backend)", () => {
  it("lists cities + shops + online products publicly, never leaks costPrice", async () => {
    const cities = await (await app.request("/api/store/cities")).json() as any;
    expect(cities.cities.map((c: any) => c.city)).toContain("TestCity");
    const shops = await (await app.request("/api/store/shops?city=TestCity")).json() as any;
    expect(shops.shops.length).toBe(1);
    expect(shops.shops[0].id).toBe("shop_test");
    const prods = await (await app.request("/api/store/shops/shop_test/products")).json() as any;
    expect(prods.total).toBe(1);
    expect(prods.products[0].id).toBe("sp1");
    expect(prods.products[0].effectivePrice).toBe(120);
    expect(prods.products[0].costPrice).toBeUndefined();
  });

  it("register needs no shop; login works by email or phone; me returns the user", async () => {
    const reg = await registerGlobal();
    expect(reg.status).toBe(201);
    const regData = (await reg.json()) as any;
    expect(regData.user.email).toBe("buyer@online.test");
    expect(regData.user).not.toHaveProperty("shopId");
    expect(regData).not.toHaveProperty("shop");

    for (const identifier of ["buyer@online.test", "9876543210"]) {
      const loginRes = await app.request("/api/store/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: identifier, password: "buyerpass1" }),
      });
      expect(loginRes.status).toBe(200);
      expect(((await loginRes.json()) as any).user.id).toBe(regData.user.id);
    }

    const me = await app.request("/api/store/me", {
      headers: { Authorization: `Bearer ${regData.accessToken}` },
    });
    expect(me.status).toBe(200);
    expect(((await me.json()) as any).user.phone).toBe("9876543210");

    // Wrong password + unknown user stay 401
    const bad = await app.request("/api/store/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "buyer@online.test", password: "wrongpass1" }),
    });
    expect(bad.status).toBe(401);
  });

  it("phone and email are globally unique", async () => {
    expect((await registerGlobal()).status).toBe(201);
    const dupPhone = await registerGlobal({ email: "other@online.test" }, "9876543210", "other@online.test");
    expect(dupPhone.status).toBe(409);
    expect(((await dupPhone.json()) as any).code).toBe("PHONE_TAKEN");
    const dupEmail = await registerGlobal({}, "9876543211", "buyer@online.test");
    expect(dupEmail.status).toBe(409);
    expect(((await dupEmail.json()) as any).code).toBe("EMAIL_TAKEN");
  });

  it("order uses the brand online price and links the shop POS row by phone", async () => {
    const p = testPrisma();
    // POS-side customer already exists in this shop (walk-in history)
    await p.customer.create({ data: { shopId: "shop_test", name: "POS Regular", phone: "9876543210", balance: 0 } });

    const reg = await registerGlobal();
    expect(reg.status).toBe(201);
    const token = (((await reg.json()) as any).accessToken as string);
    expect(token).toBeTruthy();

    const orderRes = await app.request("/api/store/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": "web-test-1" },
      body: JSON.stringify({ shopId: "shop_test", items: [{ shopProductId: "sp1", qty: 2 }], fulfilment: "pickup" }),
    });
    expect(orderRes.status).toBe(201);
    const order = ((await orderRes.json()) as any).order;
    expect(order.channel).toBe("online");
    expect(order.status).toBe("pending");
    expect(order.shopId).toBe("shop_test");
    // OnlineListing price (100) wins over the legacy ShopProduct.onlinePrice (120).
    expect(Number(order.total)).toBe(200);
    expect(order.onlineUserId).toBeTruthy();

    // Attached to the pre-existing POS row — no duplicate customer created
    const rows = await p.customer.findMany({ where: { shopId: "shop_test", phone: "9876543210" } });
    expect(rows.length).toBe(1);
    expect(order.customerId).toBe(rows[0]!.id);

    // Shared inventory: 100 → 98
    const prod = await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } });
    expect(Number(prod.stockQuantity)).toBe(98);

    // POS sees the online order
    const staff = await login(app, "staff@test.local", "staffpass1");
    const ordersRes = await app.request("/api/orders?channel=online", { headers: authHeaders(staff) });
    expect(((await ordersRes.json()) as any).orders.length).toBe(1);
  });

  it("checkout prices from the online listing, allocates FEFO batches, and cancel restores them", async () => {
    const p = testPrisma();
    await p.shopProductBatch.create({
      data: { shopProductId: "sp1", batchNo: "B1", quantity: 50, costPrice: 70, mrp: 100 },
    });
    const reg = await registerGlobal({}, "9876543260", "shopcat@online.test");
    expect(reg.status).toBe(201);
    const token = ((await reg.json()) as any).accessToken as string;

    // ShopProduct id is still accepted for the deferred storefront, but the
    // price comes from OnlineListing (100), never ShopProduct (shop 100 / online 120).
    const res = await app.request("/api/store/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ shopId: "shop_test", items: [{ shopProductId: "sp1", qty: 2 }], fulfilment: "pickup" }),
    });
    expect(res.status).toBe(201);
    const order = ((await res.json()) as any).order;
    expect(Number(order.total)).toBe(200);

    const item = order.items[0];
    expect(item.shopProductId).toBe("sp1");
    expect(item.productId).toBeUndefined();
    expect(Number(item.costPrice)).toBe(70);
    expect(item.shopProductBatchId).toBeTruthy();
    expect(item.batchAllocations).toEqual([{ batchId: item.shopProductBatchId, qty: 2 }]);

    // Shared inventory lives on the ShopProduct row and its batch.
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(98);
    expect(Number((await p.shopProductBatch.findUniqueOrThrow({ where: { id: item.shopProductBatchId } })).quantity)).toBe(48);

    // Cancel hands the stock back to both the aggregate and the exact batch.
    const cancel = await app.request(`/api/store/orders/${order.id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(cancel.status).toBe(200);
    expect(Number(((await p.shopProduct.findUnique({ where: { id: "sp1" } })) as any).stockQuantity)).toBe(100);
    expect(Number((await p.shopProductBatch.findUniqueOrThrow({ where: { id: item.shopProductBatchId } })).quantity)).toBe(50);
  });

  it("online checkout crossing the threshold opens one alert; cancelling resolves it", async () => {
    const p = testPrisma();
    // sp1 starts at 6 with threshold 5, so a qty-2 sale crosses below it.
    await p.shopProduct.update({ where: { id: "sp1" }, data: { stockQuantity: 6, lowStockThreshold: 5 } });
    const reg = await registerGlobal({}, "9876543290", "alerts@online.test");
    expect(reg.status).toBe(201);
    const token = ((await reg.json()) as any).accessToken as string;

    const res = await app.request("/api/store/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ shopId: "shop_test", items: [{ shopProductId: "sp1", qty: 2 }], fulfilment: "pickup" }),
    });
    expect(res.status).toBe(201);
    const order = ((await res.json()) as any).order;
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(4);

    const alerts = await p.stockAlert.findMany({ where: { shopId: "shop_test", shopProductId: "sp1", resolvedAt: null } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.nameSnapshot).toBe("Test Prod 1");
    expect(alerts[0]!.unit).toBe("pcs");
    expect(Number(alerts[0]!.threshold)).toBe(5);
    expect(Number(alerts[0]!.stockQuantity)).toBe(4);
    expect(await p.stockAlert.count()).toBe(1);

    const cancel = await app.request(`/api/store/orders/${order.id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(cancel.status).toBe(200);
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(6);
    expect((await p.stockAlert.findUniqueOrThrow({ where: { id: alerts[0]!.id } })).resolvedAt).not.toBeNull();
    expect(await p.stockAlert.count({ where: { shopId: "shop_test", shopProductId: "sp1", resolvedAt: null } })).toBe(0);
  });

  it("keeps one brand catalog while the default fulfilment shop decides where stock moves", async () => {
    const p = testPrisma();
    await p.shop.create({ data: { id: "shop_two", code: "GB-TEST-2", name: "Second Shop" } });
    await p.shopProduct.create({
      data: {
        id: "sp_two", shopId: "shop_two", masterProductId: "mp1",
        shopPrice: 999, costPrice: 30, stockQuantity: 40, lowStockThreshold: 5,
      },
    });
    const reg = await registerGlobal({}, "9876543220", "two@online.test");
    const token = ((await reg.json()) as any).accessToken as string;
    const auth = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
    const order = (shopId: string) =>
      app.request("/api/store/orders", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ shopId, items: [{ masterProductId: "mp1", qty: 1 }], fulfilment: "pickup" }),
      });

    expect((await order("shop_test")).status).toBe(201);
    // A second shop is not a second online store: the cart's shopId must match
    // the brand's fulfilment shop.
    const mismatch = await order("shop_two");
    expect(mismatch.status).toBe(409);
    expect(((await mismatch.json()) as any).code).toBe("SHOP_MISMATCH");

    // The online price is global even when fulfilment moves to another shop.
    await p.onlineSetting.update({ where: { id: "main" }, data: { defaultShopId: "shop_two" } });
    const second = await order("shop_two");
    expect(second.status).toBe(201);
    expect(Number(((await second.json()) as any).order.total)).toBe(100); // OnlineListing price, not shop_two's 999

    const mine = await app.request("/api/store/orders/mine", { headers: { Authorization: `Bearer ${token}` } });
    const orders = ((await mine.json()) as any).orders;
    expect(orders.length).toBe(2);
    expect(orders.map((o: any) => o.shop?.name).sort()).toEqual(["Second Shop", "Test Shop"]);

    // Per-shop POS rows linked by the same phone at each fulfilment shop.
    for (const shopId of ["shop_test", "shop_two"]) {
      expect(await p.customer.count({ where: { shopId, phone: "9876543220" } })).toBe(1);
    }
    // Stock moved in the shop that fulfilled each order.
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(99);
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp_two" } })).stockQuantity)).toBe(39);
  });

  it("defaults to the fulfilment shop and rejects foreign, offline, unstocked and small orders", async () => {
    const p = testPrisma();
    await p.shop.create({ data: { id: "shop_two", code: "GB-TEST-2", name: "Second Shop" } });
    await p.shopProduct.create({
      data: {
        id: "sp_foreign", shopId: "shop_two", masterProductId: "mp1",
        shopPrice: 10, costPrice: 5, stockQuantity: 10, lowStockThreshold: 5,
      },
    });
    const regEdge = await registerGlobal({}, "9876543230", "edge@online.test");
    expect(regEdge.status).toBe(201);
    const token = ((await regEdge.json()) as any).accessToken as string;
    const auth = (body: unknown, key?: string) =>
      app.request("/api/store/orders", {
        method: "POST",
        headers: key
          ? { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": key }
          : { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });

    // No shopId: the brand's default fulfilment shop is used.
    const defaulted = await auth({ items: [{ masterProductId: "mp1", qty: 1 }], fulfilment: "pickup" });
    expect(defaulted.status).toBe(201);
    expect(((await defaulted.json()) as any).order.shopId).toBe("shop_test");

    // A foreign ShopProduct id cannot be smuggled into the cart.
    const foreign = await auth({ items: [{ shopProductId: "sp_foreign", qty: 1 }], fulfilment: "pickup" });
    expect(foreign.status).toBe(409);
    expect(((await foreign.json()) as any).code).toBe("PRODUCT_UNAVAILABLE");

    // mp2 is not enabled in the online catalog.
    await p.onlineListing.update({ where: { masterProductId: "mp2" }, data: { isEnabled: false } });
    const offline = await auth({ items: [{ masterProductId: "mp2", qty: 1 }], fulfilment: "pickup" });
    expect(offline.status).toBe(409);
    expect(((await offline.json()) as any).code).toBe("NOT_ONLINE");

    // A listed master product with no stock row at the fulfilment shop.
    await p.masterProduct.create({
      data: { id: "mp_nostock", name: "No Stock", category: "Test", unit: "pcs", basePrice: 10, isActive: true },
    });
    await p.onlineListing.create({ data: { masterProductId: "mp_nostock", isEnabled: true, price: 10 } });
    const nostock = await auth({ items: [{ masterProductId: "mp_nostock", qty: 1 }], fulfilment: "pickup" });
    expect(nostock.status).toBe(409);
    expect(((await nostock.json()) as any).code).toBe("NOT_STOCKED");

    // Min order comes from the brand online settings.
    await p.onlineSetting.update({ where: { id: "main" }, data: { minOrderAmount: 1000 } });
    const min = await auth({ items: [{ masterProductId: "mp1", qty: 1 }], fulfilment: "pickup" });
    expect(min.status).toBe(422);
  });

  it("cancel is owner-only; staff can still confirm the flow", async () => {
    const regA = await registerGlobal({}, "9876543240", "a@online.test");
    const tokenA = ((await regA.json()) as any).accessToken as string;
    const regB = await registerGlobal({}, "9876543241", "b@online.test");
    const tokenB = ((await regB.json()) as any).accessToken as string;

    const created = await app.request("/api/store/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ shopId: "shop_test", items: [{ shopProductId: "sp1", qty: 1 }], fulfilment: "pickup" }),
    });
    const orderId = ((await created.json()) as any).order.id;

    const other = await app.request(`/api/store/orders/${orderId}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenB}` },
    });
    expect(other.status).toBe(403);

    const mine = await app.request(`/api/store/orders/${orderId}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
    });
    expect(mine.status).toBe(200);
    expect(((await mine.json()) as any).order.status).toBe("cancelled");

    // Stock restored by cancel
    const prod = await testPrisma().shopProduct.findUnique({ where: { id: "sp1" } });
    expect(Number((prod as any).stockQuantity)).toBe(100);

    // Staff confirms another fresh order through the status flow
    const fresh = await app.request("/api/store/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ shopId: "shop_test", items: [{ shopProductId: "sp1", qty: 1 }], fulfilment: "pickup" }),
    });
    const freshId = ((await fresh.json()) as any).order.id;
    const staff = await login(app, "staff@test.local", "staffpass1");
    const st = await app.request(`/api/orders/${freshId}/status`, {
      method: "PATCH",
      headers: authHeaders(staff),
      body: JSON.stringify({ status: "confirmed" }),
    });
    expect(st.status).toBe(200);
  });

  it("rejects an unknown/legacy-style productId line; shopProductId-only checkout decrements ShopProduct", async () => {
    const p = testPrisma();
    // "ptest1" no longer exists: a legacy-only cart has no row to resolve.
    const reg = await registerGlobal({}, "9876543270", "legacy@online.test");
    expect(reg.status).toBe(201);
    const token = ((await reg.json()) as any).accessToken as string;
    const post = (items: unknown[]) => app.request("/api/store/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ shopId: "shop_test", items, fulfilment: "pickup" }),
    });

    const legacy = await post([{ productId: "ptest1", qty: 1 }]);
    expect(legacy.status).toBe(400);
    expect(((await legacy.json()) as any).code).toBe("VALIDATION");
    expect(await p.order.count({ where: { shopId: "shop_test" } })).toBe(0);
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(100);

    const ok = await post([{ shopProductId: "sp1", qty: 2 }]);
    expect(ok.status).toBe(201);
    const order = ((await ok.json()) as any).order;
    expect(order.items[0].shopProductId).toBe("sp1");
    expect(order.items[0].productId).toBeUndefined();
    expect(await p.order.count({ where: { shopId: "shop_test" } })).toBe(1);
    expect(Number((await p.shopProduct.findUniqueOrThrow({ where: { id: "sp1" } })).stockQuantity)).toBe(98);
  });

  it("category listing advertises only online ShopProduct categories from MasterProduct", async () => {
    const p = testPrisma();
    await p.masterProduct.update({ where: { id: "mp1" }, data: { category: "FromMaster" } });
    // sp2 stays offline, so its master category must not be advertised.
    await p.masterProduct.update({ where: { id: "mp2" }, data: { category: "OfflineOnly" } });

    const res = await app.request("/api/store/shops/shop_test");
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.categories).toContain("FromMaster");
    expect(data.categories).not.toContain("OfflineOnly");
  });

  it("analytics top products are keyed by shopProductId", async () => {
    const reg = await registerGlobal({}, "9876543280", "analytics@online.test");
    expect(reg.status).toBe(201);
    const token = ((await reg.json()) as any).accessToken as string;
    const created = await app.request("/api/store/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ shopId: "shop_test", items: [{ shopProductId: "sp1", qty: 1 }], fulfilment: "pickup" }),
    });
    expect(created.status).toBe(201);

    const staff = await login(app, "staff@test.local", "staffpass1");
    const summary = await app.request("/api/analytics/summary?preset=7d", { headers: authHeaders(staff) });
    expect(summary.status).toBe(200);
    const data = (await summary.json()) as any;
    expect(data.topProducts.length).toBe(1);
    expect(data.topProducts[0].shopProductId).toBe("sp1");
    expect(data.topProducts[0].productId).toBeUndefined();
  });
});
