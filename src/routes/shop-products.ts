import { Hono, type Context } from "hono";
import { Prisma, type ShopProduct, type ShopProductBatch } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { getShopScope } from "../lib/shopScope.js";
import { canBrowseMasterCatalog, requireAuth, requireInventoryWrite, requireOfflineRole, requireShopManage, requireShopRead } from "../middleware/auth.js";
import type { JwtPayload } from "../lib/auth.js";
import { dec, MAX_MONEY, parseMoney } from "../lib/money.js";
import { AppError, toAppError } from "../lib/errors.js";
import { recordStockTransition } from "../lib/stockAlerts.js";
import { validateBatchInput } from "../lib/validators.js";

const shopProducts = new Hono();

shopProducts.use("*", requireAuth as any);
shopProducts.use("*", requireOfflineRole as any);

type ShopProductWithMaster = Prisma.ShopProductGetPayload<{ include: { masterProduct: true } }>;

// Batch create and PATCH share the validator formerly used by the retired
// /api/products/batches routes, so both paths enforce the same field rules.
type ValidBatchInput = ReturnType<typeof validateBatchInput>;
const BATCH_FIELDS = ["batchNo", "expiryDate", "mrp", "costPrice", "quantity"] as const;

function parseBatchInput(body: Record<string, unknown>):
  | { ok: true; value: ValidBatchInput }
  | { ok: false; error: string } {
  try {
    return { ok: true, value: validateBatchInput(body) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Invalid batch" };
  }
}

type BatchOutcome =
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "invalid"; error: string }
  | { kind: "ok"; batch: ShopProductBatch };
type BatchFailure = Exclude<BatchOutcome, { kind: "ok" }>;

function batchFailure(c: Context, outcome: BatchFailure) {
  if (outcome.kind === "forbidden") return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
  if (outcome.kind === "invalid") return c.json({ error: outcome.error, code: "VALIDATION" }, 400);
  return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
}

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
    // This list is the billing catalog read as well as the inventory list, so
    // every authenticated shop user may read it. Inventory permission only
    // gates writes (requireInventoryWrite / requireShopManage) and the
    // inventory-only aggregate routes.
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

// GET /api/shop-products/meta — catalog counts and categories for the user's scope.
// Declared before /:id so Hono never treats "meta" as a product id.
shopProducts.get("/meta", async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  try {
    if (!(await canBrowseMasterCatalog(c))) {
      return c.json({ error: "Forbidden — inventory access not granted", code: "FORBIDDEN" }, 403);
    }
    if (!shopId && user?.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);

    // Same scope as the list route: OWNER/STAFF are pinned to their JWT shop,
    // SUPER_ADMIN sees every shop unless it opts into one with x-shop-id.
    const where: Prisma.ShopProductWhereInput = { deletedAt: null, isEnabled: true };
    if (user?.role !== "SUPER_ADMIN") {
      // The no-shop check above guarantees a shop role has a JWT shopId.
      where.shopId = shopId!;
    } else if (shopId) {
      where.shopId = shopId;
    }
    const rows = await prisma.shopProduct.findMany({
      where,
      select: { stockQuantity: true, lowStockThreshold: true, masterProduct: { select: { category: true } } },
    });
    let low = 0;
    let out = 0;
    for (const row of rows) {
      // Same <= comparison as the list route's stock=low filter; Prisma cannot
      // compare these two columns in a where clause.
      if (dec(row.stockQuantity) <= dec(row.lowStockThreshold)) low += 1;
      if (dec(row.stockQuantity) <= 0) out += 1;
    }
    const categories = [...new Set(rows.map((row) => row.masterProduct.category))].sort();
    return c.json({ total: rows.length, low, out, categories });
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

// ============================================================================
// Shop-product batches — expiry / MRP / FEFO lots (owner only)
// These routes MUST stay above the /:id routes below: Hono matches in
// declaration order, so a later /:id could shadow /batches.
// ============================================================================

// GET /api/shop-products/batches?shopProductId=&activeOnly=1
shopProducts.get("/batches", requireShopRead, async (c) => {
  const { shopId } = getShopScope(c);
  if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
  const shopProductId = c.req.query("shopProductId");
  const activeOnly = !["0", "false"].includes((c.req.query("activeOnly") ?? "").toLowerCase());
  try {
    // The caller is pinned to its JWT shop; a query shopId is never trusted.
    const where: Prisma.ShopProductBatchWhereInput = { shopProduct: { shopId } };
    if (shopProductId) where.shopProductId = shopProductId;
    if (activeOnly) where.deletedAt = null;
    const batches = await prisma.shopProductBatch.findMany({
      where,
      orderBy: [{ expiryDate: "asc" }, { createdAt: "desc" }],
    });
    return c.json({ batches });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/shop-products/batches — receive stock into a new batch
shopProducts.post("/batches", requireShopManage, async (c) => {
  const { shopId } = getShopScope(c);
  if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const shopProductId = body.shopProductId ? String(body.shopProductId) : "";
    if (!shopProductId) return c.json({ error: "shopProductId required", code: "VALIDATION" }, 400);
    const parsed = parseBatchInput(body);
    if (!parsed.ok) return c.json({ error: parsed.error, code: "VALIDATION" }, 400);
    const input = parsed.value;

    const outcome = await prisma.$transaction(async (tx): Promise<BatchOutcome> => {
      const product = await tx.shopProduct.findUnique({ where: { id: shopProductId } });
      if (!product || product.deletedAt) return { kind: "not_found" };
      if (product.shopId !== shopId) return { kind: "forbidden" };

      const created = await tx.shopProductBatch.create({
        data: {
          shopProductId,
          batchNo: input.batchNo,
          expiryDate: input.expiryDate ?? undefined,
          mrp: input.mrp ?? undefined,
          costPrice: input.costPrice,
          quantity: input.quantity,
          receivedAt: new Date(),
        },
      });
      const written = await tx.shopProduct.updateMany({
        where: { id: shopProductId, deletedAt: null },
        data: { stockQuantity: { increment: input.quantity } },
      });
      // Throw, never return: returning would COMMIT the batch insert above and
      // leave a batch with no stock increment while answering 404. The catch
      // outside the transaction maps this AppError to 404/NOT_FOUND.
      if (written.count === 0) throw new AppError(404, "Not found", "NOT_FOUND");
      const after = await tx.shopProduct.findUniqueOrThrow({ where: { id: shopProductId } });
      await recordStockTransition(tx, {
        shopId,
        shopProductId,
        before: product.stockQuantity,
        after: after.stockQuantity,
        threshold: product.lowStockThreshold,
      });
      return { kind: "ok", batch: created };
    });

    if (outcome.kind !== "ok") return batchFailure(c, outcome);
    return c.json({ batch: outcome.batch }, 201);
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// PATCH /api/shop-products/batches/:id — edit batch fields and adjust stock by the delta
shopProducts.patch("/batches/:id", requireShopManage, async (c) => {
  const { shopId } = getShopScope(c);
  if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
  const id = c.req.param("id")!;
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const present = BATCH_FIELDS.filter((field) => field in body);
    if (present.length === 0) return c.json({ error: "No valid fields", code: "VALIDATION" }, 400);

    const existing = await prisma.shopProductBatch.findUnique({ where: { id }, include: { shopProduct: true } });
    if (!existing || existing.deletedAt) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (existing.shopProduct.shopId !== shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

    // Reuse the create validator so create and edit enforce identical rules.
    const parsed = parseBatchInput({
      batchNo: existing.batchNo,
      expiryDate: existing.expiryDate,
      mrp: existing.mrp,
      costPrice: existing.costPrice,
      quantity: existing.quantity,
      ...body,
    });
    if (!parsed.ok) return c.json({ error: parsed.error, code: "VALIDATION" }, 400);

    const data: Prisma.ShopProductBatchUpdateInput = {};
    if (present.includes("batchNo")) data.batchNo = parsed.value.batchNo;
    if (present.includes("expiryDate")) data.expiryDate = parsed.value.expiryDate;
    if (present.includes("mrp")) data.mrp = parsed.value.mrp;
    if (present.includes("costPrice")) data.costPrice = parsed.value.costPrice;
    if (present.includes("quantity")) data.quantity = parsed.value.quantity;
    const newQuantity = parsed.value.quantity;

    const outcome = await prisma.$transaction(async (tx): Promise<BatchOutcome> => {
      const current = await tx.shopProductBatch.findUnique({ where: { id }, include: { shopProduct: true } });
      if (!current || current.deletedAt) return { kind: "not_found" };
      if (current.shopProduct.shopId !== shopId) return { kind: "forbidden" };

      // Quantities are NUMERIC(12,3); round the delta to that scale so float
      // subtraction cannot leave a phantom increment on the stock column.
      const delta = Math.round((newQuantity - dec(current.quantity)) * 1000) / 1000;
      if (delta !== 0) {
        const before = current.shopProduct.stockQuantity;
        if (dec(before) + delta < 0) return { kind: "invalid", error: "Insufficient stock" };
        const written = await tx.shopProduct.updateMany({
          where: {
            id: current.shopProductId,
            deletedAt: null,
            ...(delta < 0 ? { stockQuantity: { gte: -delta } } : {}),
          },
          data: { stockQuantity: { increment: delta } },
        });
        if (written.count === 0) return { kind: "invalid", error: "Insufficient stock" };
        const after = await tx.shopProduct.findUniqueOrThrow({ where: { id: current.shopProductId } });
        await recordStockTransition(tx, {
          shopId,
          shopProductId: current.shopProductId,
          before,
          after: after.stockQuantity,
          threshold: current.shopProduct.lowStockThreshold,
        });
      }
      const batch = await tx.shopProductBatch.update({ where: { id }, data });
      return { kind: "ok", batch };
    });

    if (outcome.kind !== "ok") return batchFailure(c, outcome);
    return c.json({ batch: outcome.batch });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// DELETE /api/shop-products/batches/:id — soft delete returns the batch's stock
shopProducts.delete("/batches/:id", requireShopManage, async (c) => {
  const { shopId } = getShopScope(c);
  if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
  const id = c.req.param("id")!;
  try {
    const outcome = await prisma.$transaction(async (tx): Promise<BatchOutcome> => {
      const current = await tx.shopProductBatch.findUnique({ where: { id }, include: { shopProduct: true } });
      if (!current || current.deletedAt) return { kind: "not_found" };
      if (current.shopProduct.shopId !== shopId) return { kind: "forbidden" };

      const delta = -dec(current.quantity);
      if (delta < 0) {
        const written = await tx.shopProduct.updateMany({
          where: { id: current.shopProductId, deletedAt: null, stockQuantity: { gte: -delta } },
          data: { stockQuantity: { increment: delta } },
        });
        if (written.count === 0) return { kind: "invalid", error: "Insufficient stock" };
      }
      const batch = await tx.shopProductBatch.update({ where: { id }, data: { deletedAt: new Date() } });
      const after = await tx.shopProduct.findUniqueOrThrow({ where: { id: current.shopProductId } });
      await recordStockTransition(tx, {
        shopId,
        shopProductId: current.shopProductId,
        before: current.shopProduct.stockQuantity,
        after: after.stockQuantity,
        threshold: current.shopProduct.lowStockThreshold,
      });
      return { kind: "ok", batch };
    });

    if (outcome.kind !== "ok") return batchFailure(c, outcome);
    return c.json({ success: true, softDeleted: true, batch: outcome.batch });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/shop-products/batches/:id/restore — put the batch's stock back
shopProducts.post("/batches/:id/restore", requireShopManage, async (c) => {
  const { shopId } = getShopScope(c);
  if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
  const id = c.req.param("id")!;
  try {
    const outcome = await prisma.$transaction(async (tx): Promise<BatchOutcome | { kind: "already_active"; batch: ShopProductBatch }> => {
      const current = await tx.shopProductBatch.findUnique({ where: { id }, include: { shopProduct: true } });
      if (!current) return { kind: "not_found" };
      if (current.shopProduct.shopId !== shopId) return { kind: "forbidden" };
      if (!current.deletedAt) return { kind: "already_active", batch: current };

      const delta = dec(current.quantity);
      if (delta > 0) {
        const written = await tx.shopProduct.updateMany({
          where: { id: current.shopProductId, deletedAt: null },
          data: { stockQuantity: { increment: delta } },
        });
        if (written.count === 0) return { kind: "not_found" };
      }
      const batch = await tx.shopProductBatch.update({ where: { id }, data: { deletedAt: null } });
      const after = await tx.shopProduct.findUniqueOrThrow({ where: { id: current.shopProductId } });
      await recordStockTransition(tx, {
        shopId,
        shopProductId: current.shopProductId,
        before: current.shopProduct.stockQuantity,
        after: after.stockQuantity,
        threshold: current.shopProduct.lowStockThreshold,
      });
      return { kind: "ok", batch };
    });

    if (outcome.kind === "already_active") return c.json({ batch: outcome.batch, message: "Already active" });
    if (outcome.kind !== "ok") return batchFailure(c, outcome);
    return c.json({ batch: outcome.batch });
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

// PATCH /api/shop-products/:id — update shop product (enable/disable, price, per-kg rate, stock)
shopProducts.patch("/:id", requireInventoryWrite, async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  const id = c.req.param("id")!;
  try {
    const existing = await prisma.shopProduct.findUnique({ where: { id }, include: { masterProduct: true } });
    if (!existing || existing.deletedAt) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (existing.shopId !== shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

    const body = (await c.req.json()) as Record<string, unknown>;
    // Permitted STAFF may only enable/disable; every other field — including
    // shopRatePerKg — is owner-owned and rejected.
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
    // Owner override for loose-weight billing. Unlike shopPrice (whose null is
    // ignored by the guard above), both null and an empty string clear this
    // override back to the master product's rate; other values are parsed with
    // the same money helper and range checks as shopPrice/costPrice.
    if ("shopRatePerKg" in body) {
      const rawRate = body.shopRatePerKg;
      if (rawRate == null || String(rawRate).trim() === "") data.shopRatePerKg = null;
      else {
        const r = parseMoney(rawRate);
        if (isNaN(r) || r < 0 || r > MAX_MONEY) return c.json({ error: "Invalid shopRatePerKg", code: "VALIDATION" }, 400);
        data.shopRatePerKg = r;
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

// POST /api/shop-products — enable a master product at this shop.
// Owner or permitted staff (requireInventoryWrite). A staff member may only
// choose the master product; owner-owned fields are IGNORED rather than
// rejected so a shared client body still works and safe defaults are written.
// This mirrors the role matrix: only the owner may set price, per-kg rate, cost,
// threshold, opening stock, barcode or online flags, and SUPER_ADMIN never
// writes stock. A staff-created row always gets shopRatePerKg: null.
shopProducts.post("/", requireInventoryWrite, async (c) => {
  const user = currentUser(c);
  const { shopId } = getShopScope(c);
  try {
    if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);

    const body = (await c.req.json()) as Record<string, unknown>;
    const { masterProductId } = body;

    if (!masterProductId) return c.json({ error: "masterProductId required", code: "VALIDATION" }, 400);

    const master = await prisma.masterProduct.findUnique({
      where: { id: String(masterProductId) },
    });
    if (!master || master.deletedAt || !master.isActive) return c.json({ error: "Master product not found or inactive", code: "NOT_FOUND" }, 404);

    // Check if already enabled at this shop. The staff-facing 409 still goes
    // through forViewer so an already-enabled row cannot leak its cost price.
    const existing = await prisma.shopProduct.findFirst({ where: { shopId: shopId!, masterProductId: String(masterProductId), deletedAt: null } });
    if (existing) return c.json({ error: "Product already enabled at this shop", code: "ALREADY_ENABLED", shopProduct: forViewer(existing, user) }, 409);

    // Owner-independent defaults. Staff bodies never override these; only the
    // owner branch below may, so staff cannot seed price/rate/cost/threshold/
    // stock or online flags when they enable a master product.
    let sp: number | null = null;
    let rate: number | null = null;
    let cp: number = Number(master.basePrice ?? 0);
    let sq = 0;
    let lt = 10;
    let barcode: string | null = null;
    let online = false;
    let op: number | null = null;

    if (user?.role !== "STAFF") {
      const { shopPrice, shopRatePerKg, costPrice, stockQuantity, lowStockThreshold, shopBarcode, isOnline, onlinePrice } = body;
      if (shopPrice != null && String(shopPrice).trim() !== "") {
        sp = parseMoney(shopPrice);
        if (isNaN(sp) || sp < 0 || sp > MAX_MONEY) return c.json({ error: "Invalid shopPrice", code: "VALIDATION" }, 400);
      }
      // Empty/missing values keep the default null, so billing falls back to
      // MasterProduct.ratePerKg. Same parsing and bounds as shopPrice/costPrice.
      if (shopRatePerKg != null && String(shopRatePerKg).trim() !== "") {
        rate = parseMoney(shopRatePerKg);
        if (isNaN(rate) || rate < 0 || rate > MAX_MONEY) return c.json({ error: "Invalid shopRatePerKg", code: "VALIDATION" }, 400);
      }
      if (costPrice != null) {
        cp = parseMoney(costPrice);
        if (isNaN(cp) || cp < 0 || cp > MAX_MONEY) return c.json({ error: "Invalid costPrice", code: "VALIDATION" }, 400);
      }
      if (stockQuantity != null) {
        sq = Number(stockQuantity);
        if (isNaN(sq) || sq < 0) return c.json({ error: "stockQuantity must be >=0", code: "VALIDATION" }, 400);
      }
      if (lowStockThreshold != null) {
        lt = Number(lowStockThreshold);
        if (isNaN(lt) || lt < 0) return c.json({ error: "lowStockThreshold must be >=0", code: "VALIDATION" }, 400);
      }
      barcode = shopBarcode ? String(shopBarcode).trim() : null;
      online = Boolean(isOnline);
      op = onlinePrice != null && String(onlinePrice).trim() !== "" ? parseMoney(onlinePrice) : null;
    }

    const product = await prisma.shopProduct.create({
      data: {
        shopId: shopId!,
        masterProductId: String(masterProductId),
        isEnabled: true,
        shopPrice: sp,
        shopRatePerKg: rate,
        costPrice: cp,
        stockQuantity: sq,
        lowStockThreshold: lt,
        shopBarcode: barcode,
        isOnline: online,
        onlinePrice: op,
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
