import { Hono, type Context } from "hono";
import { Prisma, type ShopProduct } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { getShopScope } from "../lib/shopScope.js";
import { canBrowseMasterCatalog, requireAuth, requireInventoryWrite, requireShopManage } from "../middleware/auth.js";
import type { JwtPayload } from "../lib/auth.js";
import { dec, MAX_MONEY, parseMoney } from "../lib/money.js";
import { toAppError } from "../lib/errors.js";
import { recordStockTransition } from "../lib/stockAlerts.js";

const shopProducts = new Hono();

shopProducts.use("*", requireAuth as any);

type ShopProductWithMaster = Prisma.ShopProductGetPayload<{ include: { masterProduct: true } }>;

function currentUser(c: Context): JwtPayload | undefined {
  return c.get("user") as JwtPayload | undefined;
}

// STAFF never sees purchase cost. Strip it at every output boundary rather than
// maintaining separate serializers per endpoint.
function forViewer<T extends { costPrice?: unknown }>(product: T, user: JwtPayload | undefined): T | Omit<T, "costPrice"> {
  if (user?.role !== "STAFF") return product;
  const { costPrice: _hidden, ...safe } = product;
  return safe;
}

// GET /api/shop-products — list products for the user's shop
shopProducts.get("/", async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  const search = (c.req.query("search") ?? "").trim();
  const category = c.req.query("category") ?? "All";
  const isEnabled = c.req.query("isEnabled");
  const isOnline = c.req.query("isOnline");
  const stock = c.req.query("stock");
  const rawLimit = parseInt(c.req.query("limit") ?? "100", 10);
  const limit = isNaN(rawLimit) ? 100 : Math.min(Math.max(rawLimit, 1), 500);
  const rawPage = parseInt(c.req.query("page") ?? "1", 10);
  const page = isNaN(rawPage) ? 1 : Math.max(rawPage, 1);

  try {
    if (!(await canBrowseMasterCatalog(c))) {
      return c.json({ error: "Forbidden — inventory access not granted", code: "FORBIDDEN" }, 403);
    }
    if (!shopId && user?.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);

    const where: Record<string, unknown> = { deletedAt: null };
    // OWNER/STAFF are pinned to their JWT shop; SUPER_ADMIN sees every shop
    // unless it opts into one with x-shop-id. A query shopId is never trusted
    // for shop roles.
    if (user?.role !== "SUPER_ADMIN" || shopId) {
      where.shopId = shopId;
    }
    if (search) {
      where.OR = [
        { masterProduct: { name: { contains: search, mode: "insensitive" as const } } },
        { masterProduct: { barcode: { contains: search, mode: "insensitive" as const } } },
        { masterProduct: { brand: { contains: search, mode: "insensitive" as const } } },
        { shopBarcode: { contains: search, mode: "insensitive" as const } },
      ];
    }
    if (category && category !== "All") {
      where.masterProduct = { ...(where.masterProduct as object), category } as any;
    }
    if (isEnabled !== undefined) where.isEnabled = isEnabled === "true";
    if (isOnline !== undefined) where.isOnline = isOnline === "true";

    let items: ShopProductWithMaster[];
    let total: number;
    if (stock === "low") {
      // Prisma cannot compare two columns in a where clause; filter on the
      // fetched rows so the <= semantics stay exact for Decimal quantities.
      const matches = await prisma.shopProduct.findMany({
        where,
        include: { masterProduct: true },
        orderBy: [{ masterProduct: { name: "asc" } }],
      });
      const low = matches.filter((row) => dec(row.stockQuantity) <= dec(row.lowStockThreshold));
      total = low.length;
      items = low.slice((page - 1) * limit, page * limit);
    } else {
      const [found, count] = await Promise.all([
        prisma.shopProduct.findMany({
          where,
          include: { masterProduct: true },
          orderBy: [{ masterProduct: { name: "asc" } }],
          take: limit,
          skip: (page - 1) * limit,
        }),
        prisma.shopProduct.count({ where }),
      ]);
      items = found;
      total = count;
    }

    return c.json({ shopProducts: items.map((item) => forViewer(item, user)), total, page, limit });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// GET /api/shop-products/master/:masterProductId — see all shops carrying a master product (SUPER_ADMIN)
shopProducts.get("/master/:masterProductId", async (c) => {
  const user = currentUser(c);
  const masterProductId = c.req.param("masterProductId");
  try {
    if (user?.role !== "SUPER_ADMIN") return c.json({ error: "Forbidden — SUPER_ADMIN only", code: "FORBIDDEN" }, 403);
    const items = await prisma.shopProduct.findMany({
      where: { masterProductId, deletedAt: null },
      include: { shop: { select: { id: true, name: true, code: true } } },
      orderBy: [{ shop: { name: "asc" } }],
    });
    return c.json({ shopProducts: items.map((item) => forViewer(item, user)) });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/shop-products/:id/stock — relative stock adjustment with alert tracking
type DeltaOutcome =
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "invalid" }
  | { kind: "ok"; shopProduct: ShopProduct };

shopProducts.post("/:id/stock", requireInventoryWrite, async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  const id = c.req.param("id")!;
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const rawDelta = body.delta;
    const delta = typeof rawDelta === "number" ? rawDelta : Number(rawDelta);
    if (!Number.isFinite(delta) || delta === 0) {
      return c.json({ error: "delta must be a non-zero finite number", code: "VALIDATION" }, 400);
    }

    const outcome = await prisma.$transaction(async (tx): Promise<DeltaOutcome> => {
      const current = await tx.shopProduct.findUnique({ where: { id } });
      if (!current || current.deletedAt) return { kind: "not_found" };
      if (current.shopId !== shopId) return { kind: "forbidden" };
      if (dec(current.stockQuantity) + delta < 0) return { kind: "invalid" };

      // Keep the non-negativity check in the write itself: a concurrent
      // decrement cannot push the stored quantity below zero.
      const condition: Prisma.ShopProductWhereInput = {
        id,
        deletedAt: null,
        ...(delta < 0 ? { stockQuantity: { gte: -delta } } : {}),
      };
      const written = await tx.shopProduct.updateMany({
        where: condition,
        data: { stockQuantity: { increment: delta } },
      });
      if (written.count === 0) return { kind: "invalid" };

      const updated = await tx.shopProduct.findUniqueOrThrow({ where: { id } });
      // Always pass a shop-scoped (shopId, shopProductId) pair: the helper's
      // snapshot lookup is keyed by product id only.
      await recordStockTransition(tx, {
        shopId: current.shopId,
        shopProductId: id,
        before: current.stockQuantity,
        after: updated.stockQuantity,
        threshold: current.lowStockThreshold,
      });
      return { kind: "ok", shopProduct: updated };
    });

    switch (outcome.kind) {
      case "not_found":
        return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
      case "forbidden":
        return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
      case "invalid":
        return c.json({ error: "Insufficient stock", code: "VALIDATION" }, 400);
      case "ok":
        return c.json({ shopProduct: forViewer(outcome.shopProduct, user) });
    }
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// PATCH /api/shop-products/:id — update shop product (enable/disable, price, stock)
shopProducts.patch("/:id", requireInventoryWrite, async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  const id = c.req.param("id")!;
  try {
    const existing = await prisma.shopProduct.findUnique({ where: { id }, include: { masterProduct: true } });
    if (!existing || existing.deletedAt) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (existing.shopId !== shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

    const body = (await c.req.json()) as Record<string, unknown>;
    // Permitted STAFF may only enable/disable; every other field is owner-owned.
    if (user?.role === "STAFF") {
      const disallowed = Object.keys(body).filter((key) => key !== "isEnabled");
      if (disallowed.length > 0) {
        return c.json({ error: "Forbidden — staff may only change isEnabled", code: "FORBIDDEN" }, 403);
      }
    }
    const data: Record<string, unknown> = {};

    if (body.isEnabled != null) data.isEnabled = Boolean(body.isEnabled);
    if (body.isOnline != null) data.isOnline = Boolean(body.isOnline);

    if (body.shopPrice != null) {
      if (body.shopPrice == null || String(body.shopPrice).trim() === "") data.shopPrice = null;
      else {
        const p = parseMoney(body.shopPrice);
        if (isNaN(p) || p < 0 || p > MAX_MONEY) return c.json({ error: "Invalid shopPrice", code: "VALIDATION" }, 400);
        data.shopPrice = p;
      }
    }
    if (body.costPrice != null) {
      const cp = parseMoney(body.costPrice);
      if (isNaN(cp) || cp < 0 || cp > MAX_MONEY) return c.json({ error: "Invalid costPrice", code: "VALIDATION" }, 400);
      data.costPrice = cp;
    }
    if (body.stockQuantity != null) {
      const sq = Number(body.stockQuantity);
      if (isNaN(sq) || sq < 0) return c.json({ error: "stockQuantity must be >=0", code: "VALIDATION" }, 400);
      data.stockQuantity = sq;
    }
    if (body.lowStockThreshold != null) {
      const lt = Number(body.lowStockThreshold);
      if (isNaN(lt) || lt < 0) return c.json({ error: "lowStockThreshold must be >=0", code: "VALIDATION" }, 400);
      data.lowStockThreshold = lt;
    }
    if (body.shopBarcode != null) data.shopBarcode = body.shopBarcode ? String(body.shopBarcode).trim() : null;
    if (body.onlinePrice != null) {
      if (body.onlinePrice == null || String(body.onlinePrice).trim() === "") data.onlinePrice = null;
      else {
        const op = parseMoney(body.onlinePrice);
        if (isNaN(op) || op < 0 || op > MAX_MONEY) return c.json({ error: "Invalid onlinePrice", code: "VALIDATION" }, 400);
        data.onlinePrice = op;
      }
    }

    if (Object.keys(data).length === 0) return c.json({ error: "No valid fields", code: "VALIDATION" }, 400);

    const oldStock = dec(existing.stockQuantity);
    const oldThreshold = dec(existing.lowStockThreshold);
    const newStock = data.stockQuantity !== undefined ? Number(data.stockQuantity) : oldStock;
    const newThreshold = data.lowStockThreshold !== undefined ? Number(data.lowStockThreshold) : oldThreshold;
    const tracksStock = data.stockQuantity !== undefined || data.lowStockThreshold !== undefined;

    const product = await prisma.$transaction(async (tx) => {
      const updated = await tx.shopProduct.update({ where: { id }, data });
      if (tracksStock) {
        // The helper has one threshold field, so a threshold-only edit is
        // encoded on the NEW threshold's scale: stock is unchanged in reality,
        // but the encoded "before" shifts by the threshold delta.
        const before = oldStock + (newThreshold - oldThreshold);
        await recordStockTransition(tx, {
          shopId: existing.shopId,
          shopProductId: id,
          before,
          after: newStock,
          threshold: newThreshold,
        });
      }
      return updated;
    });
    return c.json({ shopProduct: forViewer(product, user) });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// DELETE /api/shop-products/:id — soft delete (owner only)
shopProducts.delete("/:id", requireShopManage, async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  const id = c.req.param("id");
  try {
    const existing = await prisma.shopProduct.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (existing.shopId !== shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

    // Block if there are order items referencing it
    const refs = await prisma.orderItem.findFirst({ where: { shopProductId: id } });
    if (refs) return c.json({ error: "Shop product is referenced by orders — disable instead", code: "REFERENCED" }, 409);

    const product = await prisma.shopProduct.update({ where: { id }, data: { deletedAt: new Date(), isEnabled: false } });
    return c.json({ success: true, softDeleted: true, shopProduct: forViewer(product, user) });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/shop-products — enable a master product at this shop (owner only)
shopProducts.post("/", requireShopManage, async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  try {
    if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);

    const body = (await c.req.json()) as Record<string, unknown>;
    const { masterProductId, shopPrice, costPrice, stockQuantity, lowStockThreshold, shopBarcode, isOnline, onlinePrice } = body;

    if (!masterProductId) return c.json({ error: "masterProductId required", code: "VALIDATION" }, 400);

    const master = await prisma.masterProduct.findUnique({
      where: { id: String(masterProductId) },
    });
    if (!master || master.deletedAt || !master.isActive) return c.json({ error: "Master product not found or inactive", code: "NOT_FOUND" }, 404);

    // Check if already enabled at this shop
    const existing = await prisma.shopProduct.findFirst({ where: { shopId: shopId!, masterProductId: String(masterProductId), deletedAt: null } });
    if (existing) return c.json({ error: "Product already enabled at this shop", code: "ALREADY_ENABLED", shopProduct: existing }, 409);

    let sp: number | null = null;
    if (shopPrice != null && String(shopPrice).trim() !== "") {
      sp = parseMoney(shopPrice);
      if (isNaN(sp) || sp < 0 || sp > MAX_MONEY) return c.json({ error: "Invalid shopPrice", code: "VALIDATION" }, 400);
    }
    let cp: number;
    if (costPrice != null) {
      cp = parseMoney(costPrice);
      if (isNaN(cp) || cp < 0 || cp > MAX_MONEY) return c.json({ error: "Invalid costPrice", code: "VALIDATION" }, 400);
    } else {
      cp = Number(master.basePrice ?? 0);
    }
    let sq = 0;
    if (stockQuantity != null) {
      sq = Number(stockQuantity);
      if (isNaN(sq) || sq < 0) return c.json({ error: "stockQuantity must be >=0", code: "VALIDATION" }, 400);
    }
    let lt = 10;
    if (lowStockThreshold != null) {
      lt = Number(lowStockThreshold);
      if (isNaN(lt) || lt < 0) return c.json({ error: "lowStockThreshold must be >=0", code: "VALIDATION" }, 400);
    }

    const product = await prisma.shopProduct.create({
      data: {
        shopId: shopId!,
        masterProductId: String(masterProductId),
        isEnabled: true,
        shopPrice: sp,
        costPrice: cp,
        stockQuantity: sq,
        lowStockThreshold: lt,
        shopBarcode: shopBarcode ? String(shopBarcode).trim() : null,
        isOnline: Boolean(isOnline),
        onlinePrice: onlinePrice != null && String(onlinePrice).trim() !== "" ? parseMoney(onlinePrice) : null,
      },
      include: { masterProduct: true },
    });
    return c.json({ shopProduct: forViewer(product, user) }, 201);
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

export default shopProducts;
