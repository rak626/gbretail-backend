import { Prisma } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dec } from "../../src/lib/money.js";
import { recordStockTransition, resolveOpenAlerts, type StockChange } from "../../src/lib/stockAlerts.js";
import { closeTestPrisma, seedShop, testPrisma, truncateAll } from "../helpers/db.js";

const SHOP_ID = "shop_test";
const SHOP_PRODUCT_ID = "sp1";

function change(
  before: number | Prisma.Decimal,
  after: number | Prisma.Decimal,
  threshold: number | Prisma.Decimal = 5,
): StockChange {
  return { shopId: SHOP_ID, shopProductId: SHOP_PRODUCT_ID, before, after, threshold };
}

async function apply(...changes: StockChange[]): Promise<void> {
  await testPrisma().$transaction(async (tx) => {
    for (const c of changes) await recordStockTransition(tx, c);
  });
}

beforeEach(async () => {
  await truncateAll();
  await seedShop();
});

afterAll(async () => {
  await closeTestPrisma();
});

describe("recordStockTransition", () => {
  it("creates one alert with a name/unit snapshot when stock crosses down", async () => {
    await apply(change(6, 4));

    const alerts = await testPrisma().stockAlert.findMany({ orderBy: { createdAt: "asc" } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      shopId: SHOP_ID,
      shopProductId: SHOP_PRODUCT_ID,
      nameSnapshot: "Test Prod 1",
      unit: "pcs",
      resolvedAt: null,
    });
    expect(dec(alerts[0]!.stockQuantity)).toBe(4);
    expect(dec(alerts[0]!.threshold)).toBe(5);
  });

  it("does not create a second alert while stock stays below the threshold", async () => {
    await apply(change(6, 4), change(4, 3), change(3, 2));

    expect(await testPrisma().stockAlert.count()).toBe(1);
  });

  it("resolves the open alert when stock returns above the threshold", async () => {
    await apply(change(6, 4), change(4, 6));

    const alerts = await testPrisma().stockAlert.findMany();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.resolvedAt).toBeInstanceOf(Date);
  });

  it("creates a new alert after a resolved one when stock crosses down again", async () => {
    await apply(change(6, 4), change(4, 6), change(6, 2));

    const alerts = await testPrisma().stockAlert.findMany({ orderBy: { createdAt: "asc" } });
    expect(alerts).toHaveLength(2);
    expect(alerts[0]!.resolvedAt).toBeInstanceOf(Date);
    expect(alerts[1]!.resolvedAt).toBeNull();
    expect(dec(alerts[1]!.stockQuantity)).toBe(2);
  });

  it("creates an alert for a threshold-only edit crossing the boundary with unchanged stock", async () => {
    // Threshold edits are encoded on the new threshold's scale: stock stays at 5,
    // but it was above the old threshold 4 and is at/below the new threshold 6,
    // so before = 5 + (6 - 4) = 7 under threshold 6.
    await apply(change(7, 5, 6));

    const alerts = await testPrisma().stockAlert.findMany();
    expect(alerts).toHaveLength(1);
    expect(dec(alerts[0]!.stockQuantity)).toBe(5);
    expect(dec(alerts[0]!.threshold)).toBe(6);
  });

  it("does nothing when both sides stay above or both stay below the threshold", async () => {
    await apply(change(8, 7), change(3, 2));

    expect(await testPrisma().stockAlert.count()).toBe(0);
  });

  it("treats Decimal and number inputs identically", async () => {
    await apply(change(new Prisma.Decimal("6.000"), new Prisma.Decimal("4.000"), new Prisma.Decimal("5.000")));

    const alerts = await testPrisma().stockAlert.findMany();
    expect(alerts).toHaveLength(1);
    expect(dec(alerts[0]!.stockQuantity)).toBe(4);
    expect(dec(alerts[0]!.threshold)).toBe(5);
  });

  it("writes only through the supplied transaction", async () => {
    await expect(
      testPrisma().$transaction(async (tx) => {
        await recordStockTransition(tx, change(6, 4));
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    expect(await testPrisma().stockAlert.count()).toBe(0);
  });
});

describe("resolveOpenAlerts", () => {
  it("resolves all open alerts for one shop product and leaves other products alone", async () => {
    await testPrisma().$transaction(async (tx) => {
      await tx.stockAlert.create({
        data: { shopId: SHOP_ID, shopProductId: SHOP_PRODUCT_ID, nameSnapshot: "A", stockQuantity: 4, threshold: 5, unit: "pcs" },
      });
      await tx.stockAlert.create({
        data: { shopId: SHOP_ID, shopProductId: "sp2", nameSnapshot: "B", stockQuantity: 4, threshold: 5, unit: "pcs" },
      });
    });

    await testPrisma().$transaction((tx) => resolveOpenAlerts(tx, SHOP_ID, SHOP_PRODUCT_ID));

    const alerts = await testPrisma().stockAlert.findMany({ orderBy: { nameSnapshot: "asc" } });
    expect(alerts[0]!.resolvedAt).toBeInstanceOf(Date);
    expect(alerts[1]!.resolvedAt).toBeNull();
  });
});
