// Brand-level online admin. The online presence is not a channel of a shop:
// it has one catalog price, one settings row and one order sequence, fulfilled
// from OnlineSetting.defaultShopId over that shop's physical stock.
import { Hono, type Context } from "hono";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { hashPassword } from "../lib/auth.js";
import type { JwtPayload } from "../lib/auth.js";
import { dec, MAX_MONEY, parseMoney } from "../lib/money.js";
import { AppError, toAppError } from "../lib/errors.js";
import { resolveOpenAlerts } from "../lib/stockAlerts.js";
import { restoreOrderItemStock } from "../lib/stock.js";
import {
  requireAuth,
  requireOnlineOwner,
  requireOnlineRole,
} from "../middleware/auth.js";

const online = new Hono();

online.use("*", requireAuth as any);

function currentUser(c: Context): JwtPayload | undefined {
  return c.get("user") as JwtPayload | undefined;
}

// Keep every handler's error shape identical to the rest of the API.
function route(fn: (c: Context) => Promise<Response>) {
  return async (c: Context) => {
    try {
      return await fn(c);
    } catch (e) {
      const appErr = toAppError(e);
      return c.json(
        { error: appErr.message, code: appErr.code },
        appErr.status as 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503,
      );
    }
  };
}

function moneyOrNull(v: unknown): number | null {
  if (v == null || String(v).trim() === "") return null;
  const n = parseMoney(v);
  if (isNaN(n) || n < 0 || n > MAX_MONEY) throw new AppError(400, "Invalid amount", "VALIDATION");
  return n;
}

function optionalText(v: unknown, max: number): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

async function getSetting() {
  return prisma.onlineSetting.upsert({ where: { id: "main" }, update: {}, create: { id: "main" } });
}

const ORDER_INCLUDE = {
  items: { where: { deletedAt: null } },
  onlineUser: { select: { id: true, name: true, phone: true } },
  handledByUser: { select: { id: true, name: true } },
} satisfies Prisma.OnlineOrderInclude;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// GET /api/online/settings — brand online config + active shops for the picker.
online.get(
  "/settings",
  requireOnlineRole as any,
  route(async (c) => {
    const setting = await getSetting();
    const shops = await prisma.shop.findMany({
      where: { deletedAt: null, isActive: true },
      select: { id: true, code: true, name: true, city: true },
      orderBy: { name: "asc" },
    });
    return c.json({ setting, shops });
  }),
);

// PATCH /api/online/settings — ONLINE_OWNER or SUPER_ADMIN.
online.patch(
  "/settings",
  requireOnlineOwner as any,
  route(async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const data: Prisma.OnlineSettingUpdateInput = {};

    if (body.isEnabled !== undefined) data.isEnabled = Boolean(body.isEnabled);
    if (body.pickupEnabled !== undefined) data.pickupEnabled = Boolean(body.pickupEnabled);
    if (body.deliveryEnabled !== undefined) data.deliveryEnabled = Boolean(body.deliveryEnabled);
    if (body.codEnabled !== undefined) data.codEnabled = Boolean(body.codEnabled);
    if (body.upiEnabled !== undefined) data.upiEnabled = Boolean(body.upiEnabled);
    if (body.deliveryFee !== undefined) data.deliveryFee = moneyOrNull(body.deliveryFee) ?? 0;
    if (body.freeDeliveryAbove !== undefined) data.freeDeliveryAbove = moneyOrNull(body.freeDeliveryAbove);
    if (body.minOrderAmount !== undefined) data.minOrderAmount = moneyOrNull(body.minOrderAmount) ?? 0;
    if (body.onlineNote !== undefined) data.onlineNote = optionalText(body.onlineNote, 300);
    if (body.avgPrepMinutes !== undefined) {
      if (body.avgPrepMinutes == null || String(body.avgPrepMinutes).trim() === "") data.avgPrepMinutes = null;
      else {
        const n = parseInt(String(body.avgPrepMinutes), 10);
        if (isNaN(n) || n < 0 || n > 240) throw new AppError(400, "avgPrepMinutes must be 0-240", "VALIDATION");
        data.avgPrepMinutes = n;
      }
    }
    if (body.defaultShopId !== undefined) {
      const shopId = body.defaultShopId ? String(body.defaultShopId) : null;
      if (shopId) {
        const shop = await prisma.shop.findUnique({ where: { id: shopId } });
        if (!shop || shop.deletedAt || !shop.isActive) throw new AppError(404, "Shop not found or inactive", "NOT_FOUND");
      }
      data.defaultShop = shopId ? { connect: { id: shopId } } : { disconnect: true };
    }

    await getSetting();
    const setting = await prisma.onlineSetting.update({ where: { id: "main" }, data });
    return c.json({ setting });
  }),
);

// ---------------------------------------------------------------------------
// Catalog listings
// ---------------------------------------------------------------------------

// GET /api/online/listings?search&category&isEnabled&page&limit
online.get(
  "/listings",
  requireOnlineRole as any,
  route(async (c) => {
    const search = (c.req.query("search") ?? "").trim();
    const category = c.req.query("category") ?? "All";
    const isEnabled = c.req.query("isEnabled");
    const rawLimit = parseInt(c.req.query("limit") ?? "100", 10);
    const limit = isNaN(rawLimit) ? 100 : Math.min(Math.max(rawLimit, 1), 500);
    const rawPage = parseInt(c.req.query("page") ?? "1", 10);
    const page = isNaN(rawPage) ? 1 : Math.max(rawPage, 1);

    const setting = await getSetting();
    const stockFilter = c.req.query("stock"); // "in" | "out" at the fulfilment shop

    const where: Prisma.OnlineListingWhereInput = {};
    if (isEnabled !== undefined) where.isEnabled = isEnabled === "true";
    const masterWhere: Prisma.MasterProductWhereInput = {};
    if (search) {
      masterWhere.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { barcode: { contains: search, mode: "insensitive" } },
        { brand: { contains: search, mode: "insensitive" } },
      ];
    }
    if (category && category !== "All") masterWhere.category = category;
    if ((stockFilter === "in" || stockFilter === "out") && setting.defaultShopId) {
      const atShop = { shopId: setting.defaultShopId, deletedAt: null, stockQuantity: { gt: 0 } };
      masterWhere.shopProducts = stockFilter === "in" ? { some: atShop } : { none: atShop };
    }
    if (Object.keys(masterWhere).length) where.masterProduct = masterWhere;

    const [items, total] = await Promise.all([
      prisma.onlineListing.findMany({
        where,
        include: { masterProduct: true },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: limit,
        skip: (page - 1) * limit,
      }),
      prisma.onlineListing.count({ where }),
    ]);

    // Stock lives at the fulfilment shop, but is shown next to the brand price
    // so the catalog reads like the inventory screen.
    const stockRows =
      setting.defaultShopId && items.length
        ? await prisma.shopProduct.findMany({
            where: {
              shopId: setting.defaultShopId,
              masterProductId: { in: items.map((i) => i.masterProductId) },
              deletedAt: null,
            },
            select: {
              id: true,
              masterProductId: true,
              stockQuantity: true,
              lowStockThreshold: true,
              isEnabled: true,
            },
          })
        : [];
    const stockByMaster = new Map(stockRows.map((s) => [s.masterProductId, s]));
    const listings = items.map((item) => {
      const stock = stockByMaster.get(item.masterProductId);
      return {
        ...item,
        stock: stock
          ? {
              shopProductId: stock.id,
              stockQuantity: dec(stock.stockQuantity),
              lowStockThreshold: dec(stock.lowStockThreshold),
              isEnabled: stock.isEnabled,
            }
          : null,
      };
    });

    // Header counts for the catalog screen (unfiltered), plus the category list.
    const atShop = setting.defaultShopId
      ? { shopId: setting.defaultShopId, deletedAt: null, stockQuantity: { gt: 0 } }
      : null;
    const [allTotal, enabledTotal, inStockTotal, categoryRows] = await Promise.all([
      prisma.onlineListing.count({ where: { masterProduct: { deletedAt: null } } }),
      prisma.onlineListing.count({ where: { isEnabled: true, masterProduct: { deletedAt: null } } }),
      atShop
        ? prisma.onlineListing.count({ where: { masterProduct: { deletedAt: null, shopProducts: { some: atShop } } } })
        : Promise.resolve(0),
      prisma.masterProduct.findMany({
        where: { deletedAt: null, onlineListing: { isNot: null } },
        distinct: ["category"],
        select: { category: true },
        orderBy: { category: "asc" },
      }),
    ]);
    const counts = {
      total: allTotal,
      enabled: enabledTotal,
      inStock: inStockTotal,
      outOfStock: Math.max(0, allTotal - inStockTotal),
    };
    return c.json({
      listings,
      total,
      page,
      limit,
      fulfilmentShopId: setting.defaultShopId,
      counts,
      categories: categoryRows.map((r) => r.category),
    });
  }),
);

// POST /api/online/listings — add a master product to the online catalog.
online.post(
  "/listings",
  requireOnlineOwner as any,
  route(async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const masterProductId = String(body.masterProductId ?? "");
    const master = await prisma.masterProduct.findUnique({ where: { id: masterProductId } });
    if (!master || master.deletedAt || !master.isActive) {
      throw new AppError(404, "Master product not found or inactive", "NOT_FOUND");
    }
    const existing = await prisma.onlineListing.findUnique({ where: { masterProductId } });
    if (existing) throw new AppError(409, "Product is already in the online catalog", "ALREADY_LISTED");

    const price = moneyOrNull(body.price);
    const ratePerKg = moneyOrNull(body.ratePerKg);
    if (master.is_loose && ratePerKg == null) throw new AppError(400, "ratePerKg required for loose products", "VALIDATION");
    if (!master.is_loose && price == null) throw new AppError(400, "price required for packaged products", "VALIDATION");

    const listing = await prisma.onlineListing.create({
      data: {
        masterProductId,
        price,
        ratePerKg,
        isEnabled: body.isEnabled === undefined ? true : Boolean(body.isEnabled),
        imageUrl: optionalText(body.imageUrl, 500),
        description: optionalText(body.description, 1000),
      },
      include: { masterProduct: true },
    });
    return c.json({ listing }, 201);
  }),
);

// PATCH /api/online/listings/:id
online.patch(
  "/listings/:id",
  requireOnlineOwner as any,
  route(async (c) => {
    const id = c.req.param("id");
    const existing = await prisma.onlineListing.findUnique({ where: { id }, include: { masterProduct: true } });
    if (!existing) throw new AppError(404, "Listing not found", "NOT_FOUND");

    const body = (await c.req.json()) as Record<string, unknown>;
    const data: Prisma.OnlineListingUpdateInput = {};
    if (body.price !== undefined) data.price = moneyOrNull(body.price);
    if (body.ratePerKg !== undefined) data.ratePerKg = moneyOrNull(body.ratePerKg);
    if (body.isEnabled !== undefined) data.isEnabled = Boolean(body.isEnabled);
    if (body.imageUrl !== undefined) data.imageUrl = optionalText(body.imageUrl, 500);
    if (body.description !== undefined) data.description = optionalText(body.description, 1000);
    if (Object.keys(data).length === 0) throw new AppError(400, "No valid fields", "VALIDATION");

    const finalEnabled = body.isEnabled !== undefined ? Boolean(body.isEnabled) : existing.isEnabled;
    const finalPrice = body.price !== undefined ? moneyOrNull(body.price) : existing.price;
    const finalRate = body.ratePerKg !== undefined ? moneyOrNull(body.ratePerKg) : existing.ratePerKg;
    if (finalEnabled) {
      if (existing.masterProduct.is_loose && finalRate == null) {
        throw new AppError(400, "ratePerKg required to enable a loose product", "VALIDATION");
      }
      if (!existing.masterProduct.is_loose && finalPrice == null) {
        throw new AppError(400, "price required to enable a packaged product", "VALIDATION");
      }
    }

    const listing = await prisma.onlineListing.update({ where: { id }, data, include: { masterProduct: true } });
    return c.json({ listing });
  }),
);

// DELETE /api/online/listings/:id
online.delete(
  "/listings/:id",
  requireOnlineOwner as any,
  route(async (c) => {
    const id = c.req.param("id");
    const existing = await prisma.onlineListing.findUnique({ where: { id } });
    if (!existing) throw new AppError(404, "Listing not found", "NOT_FOUND");
    await prisma.onlineListing.delete({ where: { id } });
    return c.json({ success: true, deleted: true });
  }),
);

// ---------------------------------------------------------------------------
// Online orders
// ---------------------------------------------------------------------------

// GET /api/online/orders?status&search&cursor&limit
online.get(
  "/orders",
  requireOnlineRole as any,
  route(async (c) => {
    const status = (c.req.query("status") ?? "").trim();
    const search = (c.req.query("search") ?? "").trim();
    const cursor = (c.req.query("cursor") ?? "").trim();
    const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "50", 10) || 50, 1), 100);

    const where: Prisma.OnlineOrderWhereInput = {};
    if (cursor) {
      // Cursor is base64url(createdAt ISO | id), matching the createdAt desc,
      // id desc ordering below.
      try {
        const [ts, id] = Buffer.from(cursor, "base64url").toString().split("|");
        const createdAt = new Date(ts);
        if (isNaN(createdAt.getTime()) || !id) throw new Error("bad cursor");
        where.AND = [{ OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] }];
      } catch {
        // Ignore malformed cursors: behave like the first page.
      }
    }
    if (status && status !== "all") where.status = status as any;
    if (search) {
      where.OR = [
        { orderNumber: { contains: search, mode: "insensitive" } },
        { deliveryPhone: { contains: search } },
        { onlineUser: { name: { contains: search, mode: "insensitive" } } },
      ];
    }

    const rows = await prisma.onlineOrder.findMany({
      where,
      include: ORDER_INCLUDE,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const orders = rows.slice(0, limit);
    const last = orders[orders.length - 1];
    const nextCursor = hasMore && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString("base64url") : null;
    return c.json({ orders, nextCursor });
  }),
);

// GET /api/online/orders/:id
online.get(
  "/orders/:id",
  requireOnlineRole as any,
  route(async (c) => {
    const order = await prisma.onlineOrder.findUnique({ where: { id: c.req.param("id") }, include: ORDER_INCLUDE });
    if (!order || order.deletedAt) throw new AppError(404, "Order not found", "NOT_FOUND");
    return c.json({ order });
  }),
);

// PATCH /api/online/orders/:id/status — online owner, staff and platform admin
// progress orders. Cancelling restores every FEFO batch the order consumed.
online.patch(
  "/orders/:id/status",
  requireOnlineRole as any,
  route(async (c) => {
    const id = c.req.param("id");
    const actor = currentUser(c)!;
    const body = (await c.req.json()) as Record<string, unknown>;
    const next = String(body.status ?? "").trim().toLowerCase();
    const allowedNext = ["confirmed", "packed", "out_for_delivery", "delivered", "cancelled"];
    if (!allowedNext.includes(next)) {
      throw new AppError(400, "Invalid status (confirmed|packed|out_for_delivery|delivered|cancelled)", "VALIDATION");
    }

    const existing = await prisma.onlineOrder.findUnique({ where: { id }, include: { items: true } });
    if (!existing || existing.deletedAt) throw new AppError(404, "Order not found", "NOT_FOUND");

    const cur = String(existing.status);
    const transitions: Record<string, string[]> = {
      pending: ["confirmed", "cancelled"],
      confirmed: ["packed", "cancelled"],
      packed: ["out_for_delivery", "delivered"],
      out_for_delivery: ["delivered"],
    };
    if (!(transitions[cur] ?? []).includes(next)) {
      throw new AppError(409, `Cannot move ${cur} → ${next}`, "BAD_TRANSITION");
    }

    if (next === "cancelled") {
      await prisma.$transaction(async (tx) => {
        const moved = await tx.onlineOrder.updateMany({
          where: { id, status: cur as any, deletedAt: null },
          data: { status: "cancelled", handledByUserId: actor.userId },
        });
        if (moved.count === 0) throw new AppError(409, "Order changed meanwhile — reload", "STATUS_CONFLICT");

        const restoredIds = new Set<string>();
        for (const it of existing.items ?? []) {
          const restored = await restoreOrderItemStock(tx, it);
          if (restored) restoredIds.add(restored);
        }
        for (const spid of restoredIds) {
          const sp = await tx.shopProduct.findUnique({ where: { id: spid }, select: { stockQuantity: true, lowStockThreshold: true } });
          if (sp && dec(sp.stockQuantity) > dec(sp.lowStockThreshold ?? 10)) {
            await resolveOpenAlerts(tx, existing.shopId, spid);
          }
        }
      });
    } else {
      const moved = await prisma.onlineOrder.updateMany({
        where: { id, status: cur as any, deletedAt: null },
        data: { status: next as any, handledByUserId: actor.userId },
      });
      if (moved.count === 0) throw new AppError(409, "Order changed meanwhile — reload", "STATUS_CONFLICT");
    }

    const order = await prisma.onlineOrder.findUnique({ where: { id }, include: ORDER_INCLUDE });
    return c.json({ order });
  }),
);

// ---------------------------------------------------------------------------
// Online customers (brand storefront accounts, never shop Customers)
// ---------------------------------------------------------------------------

// GET /api/online/customers?search&cursor&limit
online.get(
  "/customers",
  requireOnlineRole as any,
  route(async (c) => {
    const search = (c.req.query("search") ?? "").trim();
    const cursor = (c.req.query("cursor") ?? "").trim();
    const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "25", 10) || 25, 1), 100);

    const where: Prisma.OnlineUserWhereInput = {};
    if (cursor) {
      try {
        const [ts, id] = Buffer.from(cursor, "base64url").toString().split("|");
        const createdAt = new Date(ts);
        if (isNaN(createdAt.getTime()) || !id) throw new Error("bad cursor");
        where.AND = [{ OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] }];
      } catch {
        // Malformed cursor: behave like the first page.
      }
    }
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { phone: { contains: search } },
        { email: { contains: search, mode: "insensitive" } },
      ];
    }

    const rows = await prisma.onlineUser.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        address: true,
        createdAt: true,
        _count: { select: { onlineOrders: true } },
      },
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const sums = page.length
      ? await prisma.onlineOrder.groupBy({
          by: ["onlineUserId"],
          where: { onlineUserId: { in: page.map((u) => u.id) }, deletedAt: null, status: { not: "cancelled" } },
          _sum: { total: true },
        })
      : [];
    const spent = new Map(sums.map((s) => [s.onlineUserId, dec(s._sum.total ?? 0)]));
    const customers = page.map((u) => ({
      ...u,
      orderCount: u._count.onlineOrders,
      totalSpent: spent.get(u.id) ?? 0,
    }));
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString("base64url") : null;
    return c.json({ customers, nextCursor });
  }),
);

// ---------------------------------------------------------------------------
// Online analytics (online orders only; offline cash/khata stays elsewhere)
// ---------------------------------------------------------------------------

// GET /api/online/analytics?days=30
online.get(
  "/analytics",
  requireOnlineRole as any,
  route(async (c) => {
    const days = Math.min(Math.max(parseInt(c.req.query("days") ?? "30", 10) || 30, 1), 365);
    const since = new Date();
    since.setHours(0, 0, 0, 0);
    since.setDate(since.getDate() - (days - 1));

    const live = { orderDate: { gte: since }, deletedAt: null, status: { not: "cancelled" as any } };
    const [orders, totals, statusRows, customerCount, perCustomer, topItems, trendRows] = await Promise.all([
      prisma.onlineOrder.count({ where: { orderDate: { gte: since }, deletedAt: null } }),
      prisma.onlineOrder.aggregate({ where: live, _sum: { total: true }, _avg: { total: true } }),
      prisma.onlineOrder.groupBy({
        by: ["status"],
        where: { orderDate: { gte: since }, deletedAt: null },
        _count: { _all: true },
      }),
      prisma.onlineUser.count(),
      prisma.onlineOrder.groupBy({
        by: ["onlineUserId"],
        where: { deletedAt: null, status: { not: "cancelled" } },
        _count: { _all: true },
      }),
      prisma.onlineOrderItem.groupBy({
        by: ["name"],
        where: { deletedAt: null, onlineOrder: live },
        _sum: { lineTotal: true, quantity: true, weight: true },
        orderBy: { _sum: { lineTotal: "desc" } },
        take: 10,
      }),
      prisma.onlineOrder.findMany({ where: live, select: { orderDate: true, total: true } }),
    ]);

    const byDay = new Map<string, { date: string; orders: number; revenue: number }>();
    for (let i = 0; i < days; i++) {
      const d = new Date(since);
      d.setDate(since.getDate() + i);
      const key = d.toISOString().slice(0, 10);
      byDay.set(key, { date: key, orders: 0, revenue: 0 });
    }
    for (const row of trendRows) {
      const bucket = byDay.get(row.orderDate.toISOString().slice(0, 10));
      if (!bucket) continue;
      bucket.orders += 1;
      bucket.revenue = Number((bucket.revenue + dec(row.total)).toFixed(2));
    }

    return c.json({
      rangeDays: days,
      summary: {
        orders,
        revenue: dec(totals._sum.total ?? 0),
        avgOrderValue: Number(dec(totals._avg.total ?? 0).toFixed(2)),
        customers: customerCount,
        repeatCustomers: perCustomer.filter((r) => r._count._all > 1).length,
      },
      statusCounts: Object.fromEntries(statusRows.map((r) => [r.status, r._count._all])),
      daily: [...byDay.values()],
      topProducts: topItems.map((t) => ({
        name: t.name,
        revenue: dec(t._sum.lineTotal ?? 0),
        qty: dec(t._sum.quantity ?? 0) + dec(t._sum.weight ?? 0),
      })),
    });
  }),
);

// ---------------------------------------------------------------------------
// Dashboard summary
// ---------------------------------------------------------------------------

online.get(
  "/summary",
  requireOnlineRole as any,
  route(async (c) => {
    const setting = await getSetting();
    const start = new Date();
    start.setHours(0, 0, 0, 0);

    const [pendingOrders, inProgressOrders, deliveredToday, listingTotal, listingEnabled] = await Promise.all([
      prisma.onlineOrder.count({ where: { status: "pending", deletedAt: null } }),
      prisma.onlineOrder.count({ where: { status: { in: ["confirmed", "packed", "out_for_delivery"] }, deletedAt: null } }),
      prisma.onlineOrder.count({ where: { status: "delivered", orderDate: { gte: start }, deletedAt: null } }),
      prisma.onlineListing.count(),
      prisma.onlineListing.count({ where: { isEnabled: true } }),
    ]);

    let lowStock = 0;
    if (setting.defaultShopId) {
      const rows = await prisma.shopProduct.findMany({
        where: { shopId: setting.defaultShopId, deletedAt: null },
        select: { stockQuantity: true, lowStockThreshold: true },
      });
      lowStock = rows.filter((r) => dec(r.stockQuantity) <= dec(r.lowStockThreshold)).length;
    }

    return c.json({
      summary: { pendingOrders, inProgressOrders, deliveredToday, listingTotal, listingEnabled, lowStock },
      setting,
    });
  }),
);

export default online;
