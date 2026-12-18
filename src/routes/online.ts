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
  requireOnlineTeam,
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
  customer: { select: { id: true, name: true, phone: true } },
  onlineUser: { select: { id: true, name: true, phone: true } },
  handledByUser: { select: { id: true, name: true } },
} satisfies Prisma.OrderInclude;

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
  requireOnlineTeam as any,
  route(async (c) => {
    const status = (c.req.query("status") ?? "").trim();
    const search = (c.req.query("search") ?? "").trim();
    const cursor = (c.req.query("cursor") ?? "").trim();
    const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "50", 10) || 50, 1), 100);

    const where: Prisma.OrderWhereInput = { channel: "online" };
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
        { customer: { name: { contains: search, mode: "insensitive" } } },
        { onlineUser: { name: { contains: search, mode: "insensitive" } } },
      ];
    }

    const rows = await prisma.order.findMany({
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
  requireOnlineTeam as any,
  route(async (c) => {
    const order = await prisma.order.findUnique({ where: { id: c.req.param("id") }, include: ORDER_INCLUDE });
    if (!order || order.channel !== "online" || order.deletedAt) throw new AppError(404, "Order not found", "NOT_FOUND");
    return c.json({ order });
  }),
);

// PATCH /api/online/orders/:id/status — online owner and staff both progress
// orders. Cancelling restores every FEFO batch that the order consumed.
online.patch(
  "/orders/:id/status",
  requireOnlineTeam as any,
  route(async (c) => {
    const id = c.req.param("id");
    const actor = currentUser(c)!;
    const body = (await c.req.json()) as Record<string, unknown>;
    const next = String(body.status ?? "").trim().toLowerCase();
    const allowedNext = ["confirmed", "packed", "out_for_delivery", "delivered", "cancelled"];
    if (!allowedNext.includes(next)) {
      throw new AppError(400, "Invalid status (confirmed|packed|out_for_delivery|delivered|cancelled)", "VALIDATION");
    }

    const existing = await prisma.order.findUnique({ where: { id }, include: { items: true } });
    if (!existing || existing.deletedAt) throw new AppError(404, "Order not found", "NOT_FOUND");
    if (existing.channel !== "online") throw new AppError(400, "Not an online order", "NOT_ONLINE");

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
      const total = Number(existing.total ?? 0);
      await prisma.$transaction(async (tx) => {
        const moved = await tx.order.updateMany({
          where: { id, status: cur as any, channel: "online", deletedAt: null },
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
            await resolveOpenAlerts(tx, String(existing.shopId), spid);
          }
        }
        if (existing.customerId) {
          await tx.customer.updateMany({
            where: { id: existing.customerId },
            data: { totalSpent: { decrement: total }, totalOrders: { decrement: 1 } },
          });
        }
      });
    } else {
      const moved = await prisma.order.updateMany({
        where: { id, status: cur as any, channel: "online", deletedAt: null },
        data: { status: next as any, handledByUserId: actor.userId },
      });
      if (moved.count === 0) throw new AppError(409, "Order changed meanwhile — reload", "STATUS_CONFLICT");
    }

    const order = await prisma.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    return c.json({ order });
  }),
);

// ---------------------------------------------------------------------------
// Online team (brand-level users, no shop/counter)
// ---------------------------------------------------------------------------

const STAFF_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  isActive: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

// GET /api/online/staff
online.get(
  "/staff",
  requireOnlineOwner as any,
  route(async (c) => {
    const staff = await prisma.user.findMany({
      where: { deletedAt: null, role: { in: ["ONLINE_OWNER", "ONLINE_STAFF"] } },
      select: STAFF_SELECT,
      orderBy: { createdAt: "desc" },
    });
    return c.json({ staff });
  }),
);

// POST /api/online/staff
online.post(
  "/staff",
  requireOnlineOwner as any,
  route(async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const email = String(body.email ?? "").trim().toLowerCase();
    const password = String(body.password ?? "");
    const name = String(body.name ?? "").trim();
    if (!email || !password || !name) throw new AppError(400, "email, password, name required", "VALIDATION");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError(400, "Invalid email", "VALIDATION");
    if (password.length < 8) throw new AppError(400, "Password must be >=8 chars", "VALIDATION");
    if (name.length > 80) throw new AppError(400, "Name too long", "VALIDATION");
    const dup = await prisma.user.findFirst({ where: { email } });
    if (dup) throw new AppError(409, "Email already exists", "EMAIL_TAKEN");

    const staff = await prisma.user.create({
      data: { email, passwordHash: await hashPassword(password), name, role: "ONLINE_STAFF", shopId: null, counterId: null },
      select: STAFF_SELECT,
    });
    return c.json({ staff }, 201);
  }),
);

// PATCH /api/online/staff/:id
online.patch(
  "/staff/:id",
  requireOnlineOwner as any,
  route(async (c) => {
    const id = c.req.param("id");
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || target.deletedAt || target.role !== "ONLINE_STAFF") {
      throw new AppError(404, "Online staff not found", "NOT_FOUND");
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const data: Prisma.UserUpdateInput = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name || name.length > 80) throw new AppError(400, "Invalid name", "VALIDATION");
      data.name = name;
    }
    if (body.email !== undefined) {
      const email = String(body.email).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError(400, "Invalid email", "VALIDATION");
      const dup = await prisma.user.findFirst({ where: { email, deletedAt: null, NOT: { id } } });
      if (dup) throw new AppError(409, "Email already exists", "EMAIL_TAKEN");
      data.email = email;
    }
    if (body.password !== undefined) {
      const password = String(body.password);
      if (password.length < 8) throw new AppError(400, "Password must be >=8 chars", "VALIDATION");
      data.passwordHash = await hashPassword(password);
      data.tokenVersion = { increment: 1 };
    }
    if (body.isActive !== undefined) {
      if (id === currentUser(c)!.userId) throw new AppError(403, "Cannot change your own status", "FORBIDDEN");
      data.isActive = Boolean(body.isActive);
      data.tokenVersion = { increment: 1 };
    }
    if (Object.keys(data).length === 0) throw new AppError(400, "No valid fields", "VALIDATION");

    const staff = await prisma.user.update({ where: { id }, data, select: STAFF_SELECT });
    if (data.tokenVersion) {
      await prisma.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    return c.json({ staff });
  }),
);

// DELETE /api/online/staff/:id — soft delete + revoke sessions.
online.delete(
  "/staff/:id",
  requireOnlineOwner as any,
  route(async (c) => {
    const id = c.req.param("id");
    if (id === currentUser(c)!.userId) throw new AppError(400, "Cannot delete self", "VALIDATION");
    const target = await prisma.user.findUnique({ where: { id } });
    if (!target || target.deletedAt || target.role !== "ONLINE_STAFF") {
      throw new AppError(404, "Online staff not found", "NOT_FOUND");
    }
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false, tokenVersion: { increment: 1 } },
      });
      await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    });
    return c.json({ staff: { id }, softDeleted: true });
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
      prisma.order.count({ where: { channel: "online", status: "pending", deletedAt: null } }),
      prisma.order.count({ where: { channel: "online", status: { in: ["confirmed", "packed", "out_for_delivery"] }, deletedAt: null } }),
      prisma.order.count({ where: { channel: "online", status: "delivered", orderDate: { gte: start }, deletedAt: null } }),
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
