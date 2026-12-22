import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";
import { products } from "../src/data/products";

function createPrisma() {
  const cs = process.env.DATABASE_URL!;
  if (!cs) throw new Error("DATABASE_URL not set");
  if (cs.startsWith("prisma://")) {
    return new PrismaClient();
  }
  const adapter = new PrismaPg({ connectionString: cs });
  return new PrismaClient({ adapter });
}

const prisma = createPrisma();

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

async function hash(pw: string) {
  const rounds = parseInt(process.env.BCRYPT_ROUNDS ?? "10", 10) || 10;
  const salt = await bcrypt.genSalt(rounds);
  return bcrypt.hash(pw, salt);
}

async function upsertUserByEmail(data: {
  email: string;
  name: string;
  passwordHash: string;
  role: "SUPER_ADMIN" | "SHOP_OWNER" | "STAFF" | "ONLINE_OWNER" | "ONLINE_STAFF";
  shopId: string | null;
}) {
  const existing = await prisma.user.findFirst({ where: { email: data.email, deletedAt: null } });
  if (existing) {
    return prisma.user.update({
      where: { id: existing.id },
      data: { name: data.name, passwordHash: data.passwordHash, role: data.role, shopId: data.shopId, isActive: true, deletedAt: null },
    });
  }
  const deleted = await prisma.user.findFirst({ where: { email: data.email } });
  if (deleted) {
    return prisma.user.update({
      where: { id: deleted.id },
      data: { name: data.name, passwordHash: data.passwordHash, role: data.role, shopId: data.shopId, isActive: true, deletedAt: null },
    });
  }
  return prisma.user.create({ data: { ...data, isActive: true } });
}

/** Shared catalog: global identity, presets and suggested defaults only — no per-shop prices, stock or overrides. */
async function seedMasterCatalog() {
  for (const p of products) {
    const masterData = {
      name: p.name,
      category: p.category,
      barcode: p.barcode ?? null,
      is_loose: p.is_loose,
      unit: p.unit ?? "pcs",
      // Legacy field names map exactly: rate_per_kg -> ratePerKg, price -> basePrice.
      ratePerKg: p.rate_per_kg ?? null,
      basePrice: p.price ?? null,
      preset_weights: p.preset_weights ?? [],
      preset_prices: p.preset_prices ?? [],
      isActive: true,
      deletedAt: null,
      // No imageUrl in the demo data: none of the shops has a distinct image.
    };
    await prisma.masterProduct.upsert({
      where: { id: `m_${p.id}` },
      update: masterData,
      create: { id: `m_${p.id}`, ...masterData },
    });
  }
  console.log(`[SEED] Master catalog: ${products.length} shared products`);
}

async function seedShop(shopIndex: number, code: string, name: string, city: string, address: string) {
  const shop = await prisma.shop.upsert({
    where: { code },
    update: { name, city, address, isActive: true, deletedAt: null },
    create: { id: `shop_${shopIndex}`, code, name, address, city, isActive: true },
  });
  console.log(`[SEED] Shop ${shopIndex}: ${shop.id} — ${shop.name} (${city})`);

  await prisma.shop.updateMany({
    where: { id: shop.id, receiptName: null },
    data: {
      receiptName: name,
      gstin: `07ABCDE${String(1000 + shopIndex).padStart(4, "0")}F1Z5`,
      upiId: `${name.toLowerCase().replace(/\s+/g, "")}@upi`,
      receiptFooter: "Thank you, visit again",
      phone: `98${String(100000000 + shopIndex * 10000).slice(0, 8)}`,
    },
  });

  await prisma.shopOrderSeq.upsert({
    where: { shopId: shop.id },
    update: {},
    create: { shopId: shop.id, lastNo: 0 },
  });

  const counter1 = await prisma.counter.upsert({
    where: { id: `ctr_${shopIndex}_1` },
    update: { shopId: shop.id, name: "Counter 1", isActive: true, deletedAt: null },
    create: { id: `ctr_${shopIndex}_1`, shopId: shop.id, name: "Counter 1", isActive: true },
  });
  const counter2 = await prisma.counter.upsert({
    where: { id: `ctr_${shopIndex}_2` },
    update: { shopId: shop.id, name: "Counter 2", isActive: true, deletedAt: null },
    create: { id: `ctr_${shopIndex}_2`, shopId: shop.id, name: "Counter 2", isActive: true },
  });

  const ownerHash = await hash(process.env.SEED_OWNER_PASSWORD || "owner123");
  await upsertUserByEmail({
    email: `owner${shopIndex}@shop.local`,
    name: `Owner ${name}`,
    passwordHash: ownerHash,
    role: "SHOP_OWNER",
    shopId: shop.id,
  });
  const staffHash = await hash(process.env.SEED_STAFF_PASSWORD || "staff123");
  await upsertUserByEmail({
    email: `staff${shopIndex}@shop.local`,
    name: `Staff ${name}`,
    passwordHash: staffHash,
    role: "STAFF",
    shopId: shop.id,
  });

  console.log(`[SEED] Shop ${shopIndex} counters: ${counter1.name}, ${counter2.name}`);

  for (const p of products) {
    // Loose products are sold by rate_per_kg; packaged ones by price.
    const sell = p.price ?? p.rate_per_kg ?? 0;
    const cost = p.costPrice ?? round2(sell * 0.78);
    const lowStockThreshold = p.lowStockThreshold ?? 10;

    const listingData = {
      shopId: shop.id,
      masterProductId: `m_${p.id}`,
      isEnabled: true,
      // Legacy field names map exactly: price -> shopPrice, rate_per_kg -> shopRatePerKg.
      shopPrice: p.price ?? null,
      shopRatePerKg: p.rate_per_kg ?? null,
      costPrice: cost,
      lowStockThreshold,
      // The master barcode is global; no shop-specific override in the demo data.
      shopBarcode: null,
      deletedAt: null,
    };
    const product = await prisma.shopProduct.upsert({
      where: { id: `p${shopIndex}_${p.id}` },
      update: listingData,
      create: { id: `p${shopIndex}_${p.id}`, ...listingData, stockQuantity: 100 },
    });

    // Two batches per product with staggered expiry dates.
    const now = new Date();
    const soon = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    const later = new Date(Date.now() + 45 * 24 * 60 * 60 * 1000);

    await prisma.shopProductBatch.upsert({
      where: { id: `batch_${shopIndex}_${p.id}_a` },
      update: { batchNo: `BATCH-A-${shopIndex}`, expiryDate: soon, mrp: sell, costPrice: cost, quantity: 50, receivedAt: now },
      create: {
        id: `batch_${shopIndex}_${p.id}_a`,
        shopProductId: product.id,
        batchNo: `BATCH-A-${shopIndex}`,
        expiryDate: soon,
        mrp: sell,
        costPrice: cost,
        quantity: 50,
        receivedAt: now,
      },
    });
    await prisma.shopProductBatch.upsert({
      where: { id: `batch_${shopIndex}_${p.id}_b` },
      update: { batchNo: `BATCH-B-${shopIndex}`, expiryDate: later, mrp: sell, costPrice: cost, quantity: 50, receivedAt: now },
      create: {
        id: `batch_${shopIndex}_${p.id}_b`,
        shopProductId: product.id,
        batchNo: `BATCH-B-${shopIndex}`,
        expiryDate: later,
        mrp: sell,
        costPrice: cost,
        quantity: 50,
        receivedAt: now,
      },
    });
  }

  console.log(`[SEED] Seeded ${products.length} products + batches for shop ${shop.id}`);
  return shop;
}

async function main() {
  console.log("[SEED] Seeding 3 shops...");

  const superHash = await hash(process.env.SEED_SUPER_PASSWORD || "super123");
  await upsertUserByEmail({ email: "super@gbretail.local", name: "Super Admin", passwordHash: superHash, role: "SUPER_ADMIN", shopId: null });

  await seedMasterCatalog();

  const shop1 = await seedShop(1, "GB-SHOP-1001", "Main Bazaar Shop", "Central", "Main Road, Central Market");
  const shop2 = await seedShop(2, "GB-SHOP-1002", "East End Grocery", "East", "East Street, East End");
  const shop3 = await seedShop(3, "GB-SHOP-1003", "West Side Mart", "West", "West Avenue, West Side");

  // Brand online team: separate accounts, no shop and no counter.
  const onlineHash = await hash(process.env.SEED_ONLINE_PASSWORD || "online123");
  await upsertUserByEmail({ email: "online@gbretail.local", name: "Online Owner", passwordHash: onlineHash, role: "ONLINE_OWNER", shopId: null });
  const onlineStaff = await upsertUserByEmail({ email: "online-staff@gbretail.local", name: "Online Staff", passwordHash: onlineHash, role: "ONLINE_STAFF", shopId: null });

  // One brand online presence, fulfilled from shop 1 over its physical stock.
  await prisma.onlineSetting.upsert({
    where: { id: "main" },
    update: {
      isEnabled: true, defaultShopId: shop1.id,
      pickupEnabled: true, deliveryEnabled: true, codEnabled: true, upiEnabled: true,
      deliveryFee: 0, freeDeliveryAbove: null, minOrderAmount: 0, onlineNote: null, avgPrepMinutes: 20,
    },
    create: {
      id: "main", isEnabled: true, defaultShopId: shop1.id,
      pickupEnabled: true, deliveryEnabled: true, codEnabled: true, upiEnabled: true,
      deliveryFee: 0, minOrderAmount: 0, onlineNote: null, avgPrepMinutes: 20,
    },
  });
  await prisma.onlineOrderSeq.upsert({ where: { id: "main" }, update: {}, create: { id: "main", lastNo: 0 } });

  // Brand online catalog: first 12 sellable products, priced 10% over offline.
  let onlineCount = 0;
  for (const p of products) {
    const sell = p.is_loose ? (p.rate_per_kg ?? 0) : (p.price ?? 0);
    if (sell <= 0 || onlineCount >= 12) continue;
    onlineCount++;
    const onlinePrice = round2(sell * 1.1);
    const listing = { isEnabled: true, price: p.is_loose ? null : onlinePrice, ratePerKg: p.is_loose ? onlinePrice : null };
    await prisma.onlineListing.upsert({
      where: { masterProductId: `m_${p.id}` },
      update: listing,
      create: { masterProductId: `m_${p.id}`, ...listing },
    });
  }

  // Storefront customers and demo online orders. Online customers are their
  // own table: they are never shop Customer rows.
  const customerHash = await hash(process.env.SEED_CUSTOMER_PASSWORD || "customer123");
  const onlineCustomers = [
    { id: "online_cust_1", name: "Ravi Kumar", phone: "9876500001", email: "ravi@online.local", address: "12 MG Road" },
    { id: "online_cust_2", name: "Asha Sharma", phone: "9876500002", email: "asha@online.local", address: "8 Park Street" },
  ];
  for (const cust of onlineCustomers) {
    await prisma.onlineUser.upsert({
      where: { id: cust.id },
      update: { ...cust, passwordHash: customerHash },
      create: { ...cust, passwordHash: customerHash },
    });
  }

  const demoLines = products.slice(0, 2).map((p) => {
    const qty = p.is_loose ? 1.5 : 2;
    const unitPrice = p.is_loose ? (p.rate_per_kg ?? 0) : (p.price ?? 0);
    return { p, qty, unitPrice, lineTotal: round2(unitPrice * qty) };
  });
  const demoSubtotal = round2(demoLines.reduce((sum, l) => sum + l.lineTotal, 0));

  // Line builder for the pickup demos below: product id + qty (kg when loose).
  function seedLine(productId: string, qty: number) {
    const p = products.find((x) => x.id === productId);
    if (!p) throw new Error(`seedLine: unknown demo product ${productId}`);
    const unitPrice = p.is_loose ? (p.rate_per_kg ?? 0) : (p.price ?? 0);
    return { p, qty, unitPrice, lineTotal: round2(unitPrice * qty) };
  }
  const onlineOrderSeeds = [
    {
      id: "online_order_1", orderNumber: "WEB-SEED-0001", onlineUserId: "online_cust_1",
      status: "pending" as const, paymentMethod: "cod" as const, fulfilment: "delivery" as const,
      handledByUserId: null, deliveryAddress: "12 MG Road", deliveryPhone: "9876500001",
    },
    {
      id: "online_order_2", orderNumber: "WEB-SEED-0002", onlineUserId: "online_cust_2",
      status: "delivered" as const, paymentMethod: "upi" as const, fulfilment: "pickup" as const,
      handledByUserId: onlineStaff.id, deliveryAddress: null, deliveryPhone: "9876500002",
    },
  ];
  for (const o of onlineOrderSeeds) {
    const items = demoLines.map((l) => ({
      masterProductId: `m_${l.p.id}`,
      shopProductId: `p1_${l.p.id}`,
      name: l.p.name,
      unit: l.p.unit ?? "pcs",
      isLoose: l.p.is_loose,
      quantity: l.p.is_loose ? null : l.qty,
      weight: l.p.is_loose ? l.qty : null,
      unitPrice: l.unitPrice,
      lineTotal: l.lineTotal,
      costPrice: l.p.costPrice ?? round2(l.unitPrice * 0.78),
    }));
    const header = {
      orderNumber: o.orderNumber, shopId: shop1.id, onlineUserId: o.onlineUserId,
      handledByUserId: o.handledByUserId, status: o.status, fulfilment: o.fulfilment,
      deliveryAddress: o.deliveryAddress, deliveryPhone: o.deliveryPhone,
      subtotal: demoSubtotal, deliveryFee: 0, total: demoSubtotal, paymentMethod: o.paymentMethod,
    };
    await prisma.onlineOrder.upsert({
      where: { id: o.id },
      update: { ...header, items: { deleteMany: {}, create: items } },
      create: { id: o.id, ...header, items: { create: items } },
    });
  }

  // Demo pickup orders for the online admin queue (OnlineOrder table): one per
  // settlable status so pending → confirmed → packed can be exercised.
  const onlinePickupSeeds = [
    {
      id: "online_order_3", orderNumber: "WEB-SEED-0003", onlineUserId: "online_cust_1",
      status: "pending" as const, paymentMethod: "cod" as const, deliveryPhone: "9876500001",
      lines: [seedLine("p3", 1), seedLine("p8", 2)],
    },
    {
      id: "online_order_4", orderNumber: "WEB-SEED-0004", onlineUserId: "online_cust_2",
      status: "confirmed" as const, paymentMethod: "upi" as const, deliveryPhone: "9876500002",
      lines: [seedLine("p8", 2), seedLine("p1", 1.5)],
    },
    {
      id: "online_order_5", orderNumber: "WEB-SEED-0005", onlineUserId: "online_cust_1",
      status: "packed" as const, paymentMethod: "cod" as const, deliveryPhone: "9876500001",
      lines: [seedLine("p5", 1), seedLine("p6", 0.5)],
    },
  ];
  for (const o of onlinePickupSeeds) {
    const items = o.lines.map((l) => ({
      masterProductId: `m_${l.p.id}`,
      shopProductId: `p1_${l.p.id}`,
      name: l.p.name,
      unit: l.p.unit ?? "pcs",
      isLoose: l.p.is_loose,
      quantity: l.p.is_loose ? null : l.qty,
      weight: l.p.is_loose ? l.qty : null,
      unitPrice: l.unitPrice,
      lineTotal: l.lineTotal,
      costPrice: l.p.costPrice ?? round2(l.unitPrice * 0.78),
    }));
    const subtotal = round2(o.lines.reduce((sum, l) => sum + l.lineTotal, 0));
    const header = {
      orderNumber: o.orderNumber, shopId: shop1.id, onlineUserId: o.onlineUserId,
      handledByUserId: null, status: o.status, fulfilment: "pickup" as const,
      deliveryAddress: null, deliveryPhone: o.deliveryPhone, notes: "Seed pickup order",
      subtotal, deliveryFee: 0, total: subtotal, paymentMethod: o.paymentMethod,
    };
    await prisma.onlineOrder.upsert({
      where: { id: o.id },
      update: { ...header, items: { deleteMany: {}, create: items } },
      create: { id: o.id, ...header, items: { create: items } },
    });
  }

  // Pickup orders must carry a phone number — link the POS seeds to shop
  // customers with phones so the counter pickup flow (verify last 4 digits,
  // search by phone) works end to end.
  const pickupCustomers = [
    { id: "seed_cust_1", name: "Ravi Kumar", phone: "9876500001" },
    { id: "seed_cust_2", name: "Asha Sharma", phone: "9876500002" },
  ];
  for (const cust of pickupCustomers) {
    await prisma.customer.upsert({
      where: { id: cust.id },
      update: { name: cust.name, phone: cust.phone, shopId: shop1.id, deletedAt: null },
      create: { id: cust.id, shopId: shop1.id, name: cust.name, phone: cust.phone },
    });
  }

  // Demo pickup orders for the POS counter queue (Order table, channel=online):
  // these are what the billing-screen Pickup button lists and settles, one per
  // settlable status. No stock movement — online creation would have booked it.
  const posPickupSeeds = [
    {
      id: "pickup_order_1", orderNumber: "PICK-SEED-0001", status: "pending" as const,
      customerId: "seed_cust_1", deliveryPhone: "9876500001", notes: "Seed pickup — Ravi Kumar", minutesAgo: 30,
      lines: [seedLine("p3", 1), seedLine("p8", 2)],
    },
    {
      id: "pickup_order_2", orderNumber: "PICK-SEED-0002", status: "confirmed" as const,
      customerId: "seed_cust_2", deliveryPhone: "9876500002", notes: "Seed pickup — Asha Sharma", minutesAgo: 120,
      lines: [seedLine("p1", 2), seedLine("p2", 3)],
    },
    {
      id: "pickup_order_3", orderNumber: "PICK-SEED-0003", status: "packed" as const,
      customerId: "seed_cust_1", deliveryPhone: "9876500001", notes: "Seed pickup — Ravi Kumar", minutesAgo: 60,
      lines: [seedLine("p5", 1), seedLine("p6", 0.5)],
    },
  ];
  for (const o of posPickupSeeds) {
    const items = o.lines.map((l) => ({
      shopProductId: `p1_${l.p.id}`,
      name: l.p.name,
      price: l.unitPrice,
      unit: l.p.unit ?? "pcs",
      quantity: l.p.is_loose ? null : l.qty,
      weight: l.p.is_loose ? l.qty : null,
      lineTotal: l.lineTotal,
      costPrice: l.p.costPrice ?? round2(l.unitPrice * 0.78),
      category: l.p.category,
    }));
    const total = round2(o.lines.reduce((sum, l) => sum + l.lineTotal, 0));
    const header = {
      orderNumber: o.orderNumber, shopId: shop1.id, status: o.status, customerId: o.customerId,
      channel: "online" as const, fulfilment: "pickup" as const,
      deliveryPhone: o.deliveryPhone, deliveryAddress: null, notes: o.notes,
      total, discount: 0, roundOff: 0, paymentMethod: "cash" as const,
    };
    await prisma.order.upsert({
      where: { id: o.id },
      update: { ...header, items: { deleteMany: {}, create: items } },
      create: {
        id: o.id, ...header,
        orderDate: new Date(Date.now() - o.minutesAgo * 60 * 1000),
        createdAt: new Date(Date.now() - o.minutesAgo * 60 * 1000),
        items: { create: items },
      },
    });
  }

  // Now that every listing points at a shared master, drop the per-shop demo
  // masters an older seed left behind. Only unused demo rows are removed.
  const obsoleteIds = products.flatMap((p) => [1, 2, 3].map((shopIndex) => `m${shopIndex}_${p.id}`));
  const removed = await prisma.masterProduct.deleteMany({
    where: { id: { in: obsoleteIds }, shopProducts: { none: {} } },
  });
  console.log(`[SEED] Removed ${removed.count} stale per-shop master(s) from older demo seeds`);

  const pwSource = process.env.SEED_SUPER_PASSWORD ? "SEED_* env (custom)" : "defaults (super123/owner123/staff123)";
  console.log(`[SEED] Users: super@gbretail.local / owner1@shop.local / owner2@shop.local / owner3@shop.local / staff1@shop.local / staff2@shop.local / staff3@shop.local (pw: ${pwSource})`);
  console.log(`[SEED] Online team: online@gbretail.local / online-staff@gbretail.local (pw: ${process.env.SEED_ONLINE_PASSWORD ? "SEED_ONLINE_PASSWORD" : "online123"})`);
  console.log(`[SEED] Storefront: ${onlineCustomers.length} online customers, ${onlineOrderSeeds.length} demo online orders (pw: ${process.env.SEED_CUSTOMER_PASSWORD ? "SEED_CUSTOMER_PASSWORD" : "customer123"})`);
  console.log(`[SEED] Pickup demos: ${onlinePickupSeeds.length} storefront pickup orders (WEB-SEED-0003..0005) + ${posPickupSeeds.length} POS counter pickup orders (PICK-SEED-0001..0003, shop ${shop1.code})`);
  console.log(`[SEED] Shops: ${shop1.name} (${shop1.code}), ${shop2.name} (${shop2.code}), ${shop3.name} (${shop3.code})`);
}

main()
  .catch((e) => {
    console.error("[SEED] Error:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
