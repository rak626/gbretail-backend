import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/gbretail_test?schema=public";
  if (!url.includes("_test")) {
    throw new Error(`Refusing to run integration tests against non-test DB: ${url}`);
  }
  return url;
}

let client: PrismaClient | null = null;

export function testPrisma(): PrismaClient {
  if (!client) {
    client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: testDatabaseUrl() }) as never,
    });
  }
  return client;
}

export async function closeTestPrisma(): Promise<void> {
  if (client) {
    await client.$disconnect().catch(() => undefined);
    client = null;
  }
}

/** Wipe all tenant data between tests (dependency order for Restrict FKs). */
export async function truncateAll(): Promise<void> {
  const p = testPrisma();
  await p.$executeRawUnsafe(
    `TRUNCATE "Session","StockAlertAcknowledgement","StockAlert","LedgerEntry","OrderItem","Order","Customer","OnlineUser","OnlineListing","OnlineSetting","OnlineOrderSeq","ShopProduct","ShopProductBatch","MasterProduct","ShopOrderSeq","Counter","User","Shop" RESTART IDENTITY CASCADE`
  );
}

export type Seed = {
  shopId: string;
  ownerId: string;
  staffId: string;
  counterId: string;
  masterProductIds: string[];
  shopProductIds: string[];
};

export async function seedShop(): Promise<Seed> {
  const p = testPrisma();
  const shop = await p.shop.create({ data: { id: "shop_test", code: "GB-TEST-1", name: "Test Shop" } });
  await p.shopOrderSeq.upsert({ where: { shopId: shop.id }, update: { lastNo: 0 }, create: { shopId: shop.id, lastNo: 0 } });
  // Brand online config + sequence: online is its own business, not a shop channel.
  await p.onlineSetting.create({
    data: {
      id: "main",
      isEnabled: true,
      defaultShopId: shop.id,
      pickupEnabled: true,
      deliveryEnabled: true,
      codEnabled: true,
      upiEnabled: true,
      deliveryFee: 0,
      minOrderAmount: 0,
    },
  });
  await p.onlineOrderSeq.upsert({ where: { id: "main" }, update: { lastNo: 0 }, create: { id: "main", lastNo: 0 } });
  const counter = await p.counter.create({ data: { id: "ctr_test", shopId: shop.id, name: "Counter 1" } });
  // bcryptjs low rounds for speed
  const { hashPassword } = await import("../../src/lib/auth.js");
  const owner = await p.user.create({
    data: { email: "owner@test.local", name: "Owner", passwordHash: await hashPassword("ownerpass1"), role: "SHOP_OWNER" as any, shopId: shop.id },
  });
  const staff = await p.user.create({
    data: { email: "staff@test.local", name: "Staff", passwordHash: await hashPassword("staffpass1"), role: "STAFF" as any, shopId: shop.id, counterId: counter.id },
  });
  // One master catalog entry per product, with per-shop stock and pricing.
  const masterProductIds = ["mp1", "mp2", "mp3"];
  const shopProductIds = ["sp1", "sp2", "sp3"];
  for (const [index, name] of ["Test Prod 1", "Test Prod 2", "Test Prod 3"].entries()) {
    await p.masterProduct.create({
      data: {
        id: masterProductIds[index]!,
        name,
        category: "Test",
        unit: "pcs",
        basePrice: [100, 50, 25][index]!,
        ratePerKg: null,
        isActive: true,
      },
    });
    await p.shopProduct.create({
      data: {
        id: shopProductIds[index]!,
        shopId: shop.id,
        masterProductId: masterProductIds[index]!,
        isEnabled: true,
        shopPrice: [100, 50, 25][index]!,
        shopRatePerKg: null,
        costPrice: [70, 35, 17.5][index]!,
        stockQuantity: 100,
        lowStockThreshold: 5,
        isOnline: false,
      },
    });
    // Brand online catalog: one listing per master product, priced
    // independently of the shop row above.
    await p.onlineListing.create({
      data: {
        id: `ol${index + 1}`,
        masterProductId: masterProductIds[index]!,
        isEnabled: true,
        price: [100, 50, 25][index]!,
        ratePerKg: null,
      },
    });
  }

  return {
    shopId: shop.id,
    ownerId: owner.id,
    staffId: staff.id,
    counterId: counter.id,
    masterProductIds,
    shopProductIds,
  };
}
