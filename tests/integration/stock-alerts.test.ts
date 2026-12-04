import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Role } from "@prisma/client";
import { authHeaders, login, testApp } from "../helpers/auth.js";
import { closeTestPrisma, seedShop, testPrisma, truncateAll, type Seed } from "../helpers/db.js";
import { hashPassword } from "../../src/lib/auth.js";

const OTHER_SHOP_ID = "shop_other";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let app: ReturnType<typeof testApp>;
let seed: Seed;
let alertA2CreatedAt: string;

type ApiAlert = {
  id: string;
  shopId: string;
  shopProductId: string;
  nameSnapshot: string;
  stockQuantity: number;
  threshold: number;
  unit: string;
  resolvedAt: string | null;
  createdAt: string;
  read: boolean;
};
type AlertsBody = { alerts: ApiAlert[]; unread: number };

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
  const now = Date.now();

  await p.shop.create({ data: { id: OTHER_SHOP_ID, code: "GB-OTHER", name: "Other Shop" } });
  await p.user.create({
    data: {
      email: "other-owner@test.local",
      name: "Other Owner",
      passwordHash: await hashPassword("otherpass1"),
      role: Role.SHOP_OWNER,
      shopId: OTHER_SHOP_ID,
    },
  });
  await p.shopProduct.create({
    data: {
      id: "sp_other",
      shopId: OTHER_SHOP_ID,
      masterProductId: seed.masterProductIds[0]!,
      isEnabled: true,
      costPrice: 70,
      stockQuantity: 5,
      lowStockThreshold: 10,
    },
  });
  await p.user.create({
    data: {
      email: "super@test.local",
      name: "Super",
      passwordHash: await hashPassword("superpass1"),
      role: Role.SUPER_ADMIN,
      shopId: null,
    },
  });

  await p.stockAlert.create({
    data: {
      id: "alert_a1",
      shopId: seed.shopId,
      shopProductId: seed.shopProductIds[0]!,
      nameSnapshot: "Test Prod 1",
      stockQuantity: 4,
      threshold: 10,
      unit: "pcs",
      createdAt: new Date(now - 2 * HOUR),
    },
  });
  const a2 = await p.stockAlert.create({
    data: {
      id: "alert_a2",
      shopId: seed.shopId,
      shopProductId: seed.shopProductIds[1]!,
      nameSnapshot: "Test Prod 2",
      stockQuantity: 3,
      threshold: 5,
      unit: "pcs",
      createdAt: new Date(now - HOUR),
    },
  });
  alertA2CreatedAt = a2.createdAt.toISOString();
  await p.stockAlert.create({
    data: {
      id: "alert_other",
      shopId: OTHER_SHOP_ID,
      shopProductId: "sp_other",
      nameSnapshot: "Other Shop Prod",
      stockQuantity: 2,
      threshold: 10,
      unit: "pcs",
      createdAt: new Date(now - 30 * 60 * 1000),
    },
  });
});

async function tokenFor(email: "owner@test.local" | "staff@test.local" | "other-owner@test.local" | "super@test.local") {
  const password = email.startsWith("super")
    ? "superpass1"
    : email.startsWith("other")
      ? "otherpass1"
      : email.startsWith("staff")
        ? "staffpass1"
        : "ownerpass1";
  return login(app, email, password);
}

describe("stock alert bell endpoint", () => {
  it("shows the caller's shop alerts (including to staff without inventory rights) and ignores a query shopId", async () => {
    for (const email of ["owner@test.local", "staff@test.local"] as const) {
      const res = await app.request("/api/stock-alerts?shopId=shop_other", { headers: authHeaders(await tokenFor(email)) });
      expect(res.status, email).toBe(200);
      const body = (await res.json()) as AlertsBody;
      expect(body.unread).toBe(2);
      expect(body.alerts.map((a) => a.id)).toEqual(["alert_a2", "alert_a1"]);
      expect(body.alerts.map((a) => a.shopId)).toEqual([seed.shopId, seed.shopId]);
      expect(body.alerts.some((a) => a.id === "alert_other")).toBe(false);
      expect(body.alerts[0]).toEqual({
        id: "alert_a2",
        shopId: seed.shopId,
        shopProductId: seed.shopProductIds[1],
        nameSnapshot: "Test Prod 2",
        stockQuantity: 3,
        threshold: 5,
        unit: "pcs",
        resolvedAt: null,
        createdAt: alertA2CreatedAt,
        read: false,
      });
    }
  });

  it("keeps unread state per user and upserts on repeated reads", async () => {
    const ownerHeaders = authHeaders(await tokenFor("owner@test.local"));
    const staffHeaders = authHeaders(await tokenFor("staff@test.local"));
    const p = testPrisma();
    // The seeded staff member has canManageInventory = false by default.
    expect((await p.user.findFirstOrThrow({ where: { email: "staff@test.local" } })).canManageInventory).toBe(false);

    const read = await app.request("/api/stock-alerts/alert_a1/read", { method: "POST", headers: ownerHeaders });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ success: true });

    const ownerAfter = (await (await app.request("/api/stock-alerts", { headers: ownerHeaders })).json()) as AlertsBody;
    expect(ownerAfter.unread).toBe(1);
    expect(ownerAfter.alerts.find((a) => a.id === "alert_a1")?.read).toBe(true);
    expect(ownerAfter.alerts.find((a) => a.id === "alert_a2")?.read).toBe(false);

    const staffAfter = (await (await app.request("/api/stock-alerts", { headers: staffHeaders })).json()) as AlertsBody;
    expect(staffAfter.unread).toBe(2);
    expect(staffAfter.alerts.every((a) => a.read === false)).toBe(true);

    // Re-reading the same alert is an upsert, not a second row or a second unread decrement.
    const again = await app.request("/api/stock-alerts/alert_a1/read", { method: "POST", headers: ownerHeaders });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ success: true });
    expect(await p.stockAlertAcknowledgement.count({ where: { alertId: "alert_a1" } })).toBe(1);
    const ownerAgain = (await (await app.request("/api/stock-alerts", { headers: ownerHeaders })).json()) as AlertsBody;
    expect(ownerAgain.unread).toBe(1);

    const staffRead = await app.request("/api/stock-alerts/alert_a2/read", { method: "POST", headers: staffHeaders });
    expect(staffRead.status).toBe(200);
    const staffAgain = (await (await app.request("/api/stock-alerts", { headers: staffHeaders })).json()) as AlertsBody;
    expect(staffAgain.unread).toBe(1);
    expect(staffAgain.alerts.find((a) => a.id === "alert_a2")?.read).toBe(true);
    const ownerStill = (await (await app.request("/api/stock-alerts", { headers: ownerHeaders })).json()) as AlertsBody;
    expect(ownerStill.unread).toBe(1);
    expect(ownerStill.alerts.find((a) => a.id === "alert_a2")?.read).toBe(false);
  });

  it("never exposes or acknowledges another shop's alert", async () => {
    const headers = authHeaders(await tokenFor("owner@test.local"));
    const list = await app.request("/api/stock-alerts", { headers });
    expect(list.status).toBe(200);
    expect(((await list.json()) as AlertsBody).alerts.some((a) => a.id === "alert_other")).toBe(false);

    const otherOwnerList = await app.request("/api/stock-alerts", { headers: authHeaders(await tokenFor("other-owner@test.local")) });
    expect(otherOwnerList.status).toBe(200);
    expect(((await otherOwnerList.json()) as AlertsBody).alerts.map((a) => a.id)).toEqual(["alert_other"]);

    const read = await app.request("/api/stock-alerts/alert_other/read", { method: "POST", headers });
    expect(read.status).toBe(403);
    expect(((await read.json()) as { code: string }).code).toBe("FORBIDDEN");
    expect(await testPrisma().stockAlertAcknowledgement.count({ where: { alertId: "alert_other" } })).toBe(0);
  });

  it("denies SUPER_ADMIN on both routes even with an x-shop-id header", async () => {
    const headers = authHeaders(await tokenFor("super@test.local"), { "x-shop-id": seed.shopId });
    const list = await app.request("/api/stock-alerts", { headers });
    expect(list.status).toBe(403);
    expect(((await list.json()) as { code: string }).code).toBe("FORBIDDEN");

    const read = await app.request("/api/stock-alerts/alert_a1/read", { method: "POST", headers });
    expect(read.status).toBe(403);
    expect(((await read.json()) as { code: string }).code).toBe("FORBIDDEN");
    expect(await testPrisma().stockAlertAcknowledgement.count({ where: { alertId: "alert_a1" } })).toBe(0);
  });

  it("returns only the 50 newest unresolved-or-recent alerts while counting every unread one", async () => {
    const p = testPrisma();
    const now = Date.now();
    const bulkStart = now - 3 * DAY;
    for (let i = 0; i < 51; i += 1) {
      await p.stockAlert.create({
        data: {
          id: `bulk_${i}`,
          shopId: seed.shopId,
          shopProductId: seed.shopProductIds[0]!,
          nameSnapshot: "Test Prod 1",
          stockQuantity: 2,
          threshold: 10,
          unit: "pcs",
          createdAt: new Date(bulkStart + i * 60_000),
        },
      });
    }
    // Resolved recently: still visible. Resolved long ago: hidden.
    await p.stockAlert.create({
      data: {
        id: "resolved_recent",
        shopId: seed.shopId,
        shopProductId: seed.shopProductIds[0]!,
        nameSnapshot: "Test Prod 1",
        stockQuantity: 1,
        threshold: 10,
        unit: "pcs",
        createdAt: new Date(now - 45 * 60_000),
        resolvedAt: new Date(now - 20 * 60_000),
      },
    });
    await p.stockAlert.create({
      data: {
        id: "resolved_old",
        shopId: seed.shopId,
        shopProductId: seed.shopProductIds[0]!,
        nameSnapshot: "Test Prod 1",
        stockQuantity: 1,
        threshold: 10,
        unit: "pcs",
        createdAt: new Date(now - 40 * DAY),
        resolvedAt: new Date(now - 39 * DAY),
      },
    });

    const res = await app.request("/api/stock-alerts", { headers: authHeaders(await tokenFor("owner@test.local")) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AlertsBody;
    const ids = body.alerts.map((a) => a.id);
    expect(body.alerts).toHaveLength(50);
    expect(ids[0]).toBe("resolved_recent");
    expect(ids).toContain("bulk_4");
    expect(ids).not.toContain("bulk_0");
    expect(ids).not.toContain("resolved_old");
    expect(ids).not.toContain("alert_other");
    // 2 seeded + 51 bulk + 1 recently resolved unread; the list itself is capped at 50.
    expect(body.unread).toBe(54);
  });
});
