import { Hono } from "hono";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { getShopScope } from "../lib/shopScope.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { parseMoney, MAX_MONEY } from "../lib/money.js";
import { validateBatchInput, parseExpiry } from "../lib/validators.js";

const products = new Hono();

products.use("*", requireAuth as any);

// STAFF can only mutate inventory when the owner granted canManageInventory.
// Checked fresh from DB (not the token) so owner revoke/grant applies immediately.
async function staffInventoryDenied(c: unknown): Promise<boolean> {
  const user = ((c as any).get("user" as any) as any) || {};
  if (!user || user.role !== "STAFF") return false;
  try {
    const row = await prisma.user.findUnique({ where: { id: user.userId }, select: { canManageInventory: true } as any });
    return !(row as any)?.canManageInventory;
  } catch {
    return true;
  }
}

// Cost is owner-only: strip costPrice for STAFF without inventory permission.
// Client-side hiding is not a guard — the API must never leak buy prices.
async function stripCostForStaff(c: unknown, rows: any[]): Promise<any[]> {
  const user = ((c as any).get("user" as any) as any) || {};
  if (!user || user.role !== "STAFF") return rows;
  if (!(await staffInventoryDenied(c))) return rows;
  return rows.map((p) => {
    if (!p || typeof p !== "object") return p;
    const { costPrice: _omit, ...rest } = p as any;
    return rest;
  });
}

// GET /api/products?search&category&limit&page&shopId&stock&sortBy&sortOrder
// stock: all | in | low | out — low/out compare per-row stockQuantity vs lowStockThreshold.
// sortBy: name | price | stock | category | recent — sortOrder: asc | desc
// Pagination: legacy ?page (deprecated) OR ?cursor → { nextCursor }
// (cursor mode uses createdAt desc; stock=low not supported with cursor — use offset).
products.get("/", async (c) => {
  const rawSearch = (c.req.query("search") ?? "").trim();
  const search = rawSearch;
  const category = c.req.query("category") ?? "All";
  const stock = (c.req.query("stock") ?? "all").toLowerCase();
  const sortBy = (c.req.query("sortBy") ?? "name").toLowerCase();
  const sortOrder = (c.req.query("sortOrder") ?? "asc").toLowerCase() === "desc" ? "desc" : "asc";
  const rawLimit = parseInt(c.req.query("limit") ?? "100", 10);
  const limit = isNaN(rawLimit) ? 100 : Math.min(Math.max(rawLimit, 1), 200);
  const rawPage = parseInt(c.req.query("page") ?? "1", 10);
  const page = isNaN(rawPage) ? 1 : Math.max(rawPage, 1);
  const user = (c as any).get("user" as any) as any;
  const { shopId } = getShopScope(c);

  try {
    // Validate cursor up front so ?cursor=bogus is always 400,
    // including with stock=low (which is unsupported in cursor mode).
    const cursorParamEarly = c.req.query("cursor") ?? null;
    let decodedCursor: { createdAt: string; id: string } | null = null;
    if (cursorParamEarly) {
      const { decodeCursor: pdcEarly } = await import("../lib/pagination.js");
      decodedCursor = pdcEarly(cursorParamEarly);
      if (!decodedCursor) return c.json({ error: "Invalid cursor", code: "INVALID_CURSOR" }, 400);
      if (stock === "low") return c.json({ error: "stock=low not supported with cursor — use ?page", code: "CURSOR_UNSUPPORTED" }, 400);
    }
    const where: Record<string, unknown> = { deletedAt: null };
    if (shopId) {
      (where as any).shopId = shopId;
    } else if (user?.role !== "SUPER_ADMIN") {
      return c.json({ error: "Shop not assigned — contact admin", code: "NO_SHOP" }, 403);
    }
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" as const } },
        { barcode: { contains: search, mode: "insensitive" as const } },
      ];
    }
    if (category && category !== "All") {
      if (category === "Loose Items") {
        (where as Record<string, unknown>).is_loose = true;
      } else {
        (where as Record<string, unknown>).category = category;
      }
    }
    // Stock-status filter. out/in are single-column; low needs a
    // column-to-column compare (stockQuantity <= lowStockThreshold) which
    // Prisma where cannot express — resolve matching ids via raw SQL first.
    if (stock === "out") {
      (where as Record<string, unknown>).stockQuantity = { lte: 0 };
    } else if (stock === "in") {
      (where as Record<string, unknown>).stockQuantity = { gt: 0 };
    } else if (stock === "low") {
      try {
        const stockConds: Prisma.Sql[] = [Prisma.sql`"deletedAt" IS NULL`];
        if (shopId) stockConds.push(Prisma.sql`"shopId" = ${shopId}`);
        // mirror base filters so counts stay consistent with the table
        if (search) stockConds.push(Prisma.sql`("name" ILIKE ${`%${search}%`} OR "barcode" ILIKE ${`%${search}%`})`);
        if (category && category !== "All") {
          if (category === "Loose Items") stockConds.push(Prisma.sql`"is_loose" = true`);
          else stockConds.push(Prisma.sql`"category" = ${category}`);
        }
        const lowIds = await prisma.$queryRaw<Array<{ id: string }>>(
          Prisma.sql`SELECT "id" FROM "Product" WHERE ${Prisma.join(stockConds, " AND ")} AND "stockQuantity" > 0 AND "stockQuantity" <= "lowStockThreshold" LIMIT 5000`
        );
        const ids = lowIds.map((r) => r.id);
        if (ids.length === 0) return c.json({ products: [], total: 0, page, limit, source: "db" });
        (where as Record<string, unknown>).id = { in: ids };
      } catch {
        return c.json({ error: "Failed to load products", code: "INTERNAL_ERROR" }, 500);
      }
    }

    const orderBy =
      sortBy === "stock"
        ? { stockQuantity: sortOrder }
        : sortBy === "price"
          ? [{ price: sortOrder }, { rate_per_kg: sortOrder }, { name: "asc" }]
          : sortBy === "category"
            ? [{ category: sortOrder }, { name: "asc" }]
            : sortBy === "recent"
              ? { updatedAt: sortOrder }
              : { name: sortOrder };

    if (cursorParamEarly) {
      const { encodeCursor: pec0, cursorWhere: pcw0 } = await import("../lib/pagination.js");
      const rows0 = await prisma.product.findMany({
        where: { AND: [where, pcw0(decodedCursor)] } as any,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
      const hasMore0 = rows0.length > limit;
      const page00 = hasMore0 ? rows0.slice(0, limit) : rows0;
      const last0: any = page00[page00.length - 1];
      return c.json({ products: await stripCostForStaff(c, page00), nextCursor: hasMore0 && last0 ? pec0(last0.createdAt, last0.id) : null, limit, source: "db" });
    }

    const [items, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: orderBy as never,
        take: limit,
        skip: (page - 1) * limit,
      }),
      prisma.product.count({ where }),
    ]);

    return c.json({ products: await stripCostForStaff(c, items as any[]), total, page, limit, source: "db" });
  } catch (e) {
    // No hardcoded fallback: catalog is shop data and must come from the DB.
    // A failure here is honest (offline clients use their cached catalog).
    return c.json({ error: "Failed to load products", code: "INTERNAL_ERROR" }, 500);
  }
});

// GET /api/products/meta — shop-wide totals + categories + stock value (must be before /:id).
// Header KPIs must not depend on table pagination; low/out compare per-row
// stockQuantity against that row's own lowStockThreshold.
// stockValueCost = SUM(stock*qty cost), stockValueSell = SUM(stock*qty sell price/rate).
products.get("/meta", async (c) => {
  const user = (c as any).get("user" as any) as any;
  const { shopId } = getShopScope(c);
  try {
    if (!shopId && user?.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned — contact admin", code: "NO_SHOP" }, 403);
    const conds: Prisma.Sql[] = [Prisma.sql`"deletedAt" IS NULL`];
    if (shopId) conds.push(Prisma.sql`"shopId" = ${shopId}`);
    const rows = await prisma.$queryRaw<Array<{ total: number; low: number; out: number; valuecost: number; valuesell: number }>>(
      Prisma.sql`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE "stockQuantity" <= "lowStockThreshold")::int AS low, COUNT(*) FILTER (WHERE "stockQuantity" <= 0)::int AS out, COALESCE(SUM("stockQuantity" * "costPrice"), 0)::float AS valuecost, COALESCE(SUM("stockQuantity" * COALESCE("price", "rate_per_kg", 0)), 0)::float AS valuesell FROM "Product" WHERE ${Prisma.join(conds, " AND ")}`
    );
    const cats = await prisma.product.findMany({
      where: { deletedAt: null, ...(shopId ? { shopId } : {}) } as any,
      select: { category: true },
      distinct: ["category"],
      orderBy: { category: "asc" },
    });
    const agg = rows[0] ?? { total: 0, low: 0, out: 0, valuecost: 0, valuesell: 0 };
    const hideCost = await staffInventoryDenied(c);

    // Expiry alerts: batches expiring within 7 days, or already past expiry with stock remaining
    const now = new Date();
    const in7Days = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const expConds: Prisma.Sql[] = [Prisma.sql`"deletedAt" IS NULL`, Prisma.sql`"quantity" > 0`];
    if (shopId) expConds.push(Prisma.sql`"shopId" = ${shopId}`);
    const expiryRows = await prisma.$queryRaw<Array<{ expiringSoon: number; expired: number }>>(
      Prisma.sql`SELECT COUNT(*) FILTER (WHERE "expiryDate" IS NOT NULL AND "expiryDate" <= ${in7Days} AND "expiryDate" >= ${now})::int AS expiringSoon, COUNT(*) FILTER (WHERE "expiryDate" IS NOT NULL AND "expiryDate" < ${now})::int AS expired FROM "ProductBatch" WHERE ${Prisma.join(expConds, " AND ")}`
    );
    const expiryAgg = expiryRows[0] ?? { expiringSoon: 0, expired: 0 };

    return c.json({
      total: agg.total,
      low: agg.low,
      out: agg.out,
      stockValueCost: hideCost ? 0 : (agg.valuecost ?? 0),
      stockValueSell: agg.valuesell ?? 0,
      categories: cats.map((r) => r.category),
      expiringSoon: (expiryAgg as any).expiringSoon ?? 0,
      expired: (expiryAgg as any).expired ?? 0,
    });
  } catch (e) {
    return c.json({ error: "Failed to load product stats", code: "INTERNAL_ERROR", total: 0, low: 0, out: 0, stockValueCost: 0, stockValueSell: 0, categories: [], expiringSoon: 0, expired: 0 }, 500);
  }
});

// GET /api/products/:id
products.get("/:id", async (c) => {
  const id = c.req.param("id");
  const user = (c as any).get("user" as any) as any;
  const { shopId } = getShopScope(c);
  try {
    const product = await prisma.product.findUnique({ where: { id } });
    if (!product || (product as any).deletedAt) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (shopId && (product as any).shopId && (product as any).shopId !== shopId && user.role !== "SUPER_ADMIN") {
      return c.json({ error: "Forbidden — product belongs to another shop", code: "FORBIDDEN" }, 403);
    }
    if (!shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
    return c.json({ product: (await stripCostForStaff(c, [product as any]))[0] });
  } catch (e) {
    const { toAppError: toAppErrGet } = await import("../lib/errors.js");
    const appErr = toAppErrGet(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// POST /api/products
products.post("/", async (c) => {
  try {
    if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
    const user = (c as any).get("user" as any) as any;
    const body = await c.req.json();
    let shopId: string | null = ((c as any).get("shopId" as any) as string | null) || user?.shopId || null;
    if (user.role === "SUPER_ADMIN" && (body as any).shopId) shopId = String((body as any).shopId);
    if (!shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
    if (user.role === "SUPER_ADMIN" && !shopId) return c.json({ error: "shopId required for SUPER_ADMIN", code: "SHOP_REQUIRED" }, 400);

    const { id, name, is_loose, rate_per_kg, barcode, price, costPrice, unit, category, preset_weights, preset_prices, stockQuantity, lowStockThreshold, isOnline, onlinePrice, imageUrl } = body as any;

    if (!name || !category) {
      return c.json({ error: "name and category required", code: "VALIDATION" }, 400);
    }
    if (costPrice == null || isNaN(Number(costPrice)) || Number(costPrice) < 0) {
      return c.json({ error: "costPrice (buying price) is required and must be >=0", code: "VALIDATION" }, 400);
    }
    const costRounded = parseMoney(costPrice);
    if (isNaN(costRounded) || costRounded > MAX_MONEY) return c.json({ error: "Invalid costPrice (max 2 decimals)", code: "VALIDATION" }, 400);
    if (is_loose) {
      if (rate_per_kg == null || isNaN(Number(rate_per_kg)) || Number(rate_per_kg) <= 0) {
        return c.json({ error: "rate_per_kg required for loose", code: "VALIDATION" }, 400);
      }
      const r = parseMoney(rate_per_kg);
      if (isNaN(r) || r <= 0 || r > MAX_MONEY) return c.json({ error: "Invalid rate_per_kg (max 2 decimals)", code: "VALIDATION" }, 400);
    } else {
      if (price == null || isNaN(Number(price)) || Number(price) < 0) {
        return c.json({ error: "price required for packaged", code: "VALIDATION" }, 400);
      }
      const p = parseMoney(price);
      if (isNaN(p) || p > MAX_MONEY) return c.json({ error: "Invalid price (max 2 decimals)", code: "VALIDATION" }, 400);
    }

    if (barcode) {
      const trimmed = String(barcode).trim();
      // per-shop barcode uniqueness (allow same barcode across shops)
      const existing = await prisma.product.findFirst({ where: { barcode: trimmed, shopId: shopId!, deletedAt: null } as any });
      if (existing && (existing as any).id !== id) {
        return c.json({ error: "Barcode already exists in this shop", code: "BARCODE_TAKEN" }, 409);
      }
      // also global uniqueness fallback for old data where shopId null — check global
      if (!shopId) {
        const global = await prisma.product.findUnique({ where: { barcode: trimmed } } as any);
        if (global && (global as any).id !== id) return c.json({ error: "Barcode already exists", code: "BARCODE_TAKEN" }, 409);
      }
    }

    const data: Record<string, unknown> = {
      shopId,
      name: String(name).trim(),
      is_loose: Boolean(is_loose),
      rate_per_kg: rate_per_kg != null ? parseMoney(rate_per_kg) : null,
      barcode: barcode ? String(barcode).trim() : null,
      price: price != null ? parseMoney(price) : null,
      costPrice: costRounded,
      unit: unit ? String(unit) : "pcs",
      category: String(category),
      preset_weights: Array.isArray(preset_weights) ? (preset_weights as unknown[]).map(Number).filter((n) => !isNaN(n)) : [],
      preset_prices: Array.isArray(preset_prices) ? (preset_prices as unknown[]).map((v) => parseMoney(v)).filter((n) => !isNaN(n)) : [],
      stockQuantity: stockQuantity != null ? Number(stockQuantity) : 100,
      lowStockThreshold: lowStockThreshold != null ? Number(lowStockThreshold) : 10,
      // Online curation — same product line, online-specific price/visibility.
      isOnline: isOnline != null ? Boolean(isOnline) : false,
      onlinePrice: onlinePrice != null && String(onlinePrice).trim() !== "" ? parseMoney(onlinePrice) : null,
      imageUrl: imageUrl ? String(imageUrl).trim().slice(0, 500) : null,
    };

    // validate stockQuantity
    if ((data.stockQuantity as number) < 0) return c.json({ error: "stockQuantity cannot be negative", code: "VALIDATION" }, 400);
    if (isNaN(data.lowStockThreshold as number) || (data.lowStockThreshold as number) < 0) return c.json({ error: "lowStockThreshold must be >= 0", code: "VALIDATION" }, 400);
    if (data.preset_weights && (data.preset_weights as number[]).some((n) => n <= 0)) return c.json({ error: "preset_weights must be positive", code: "VALIDATION" }, 400);
    if (data.onlinePrice != null) {
      const op = data.onlinePrice as number;
      if (isNaN(op) || op < 0 || op > MAX_MONEY) return c.json({ error: "Invalid onlinePrice (max 2 decimals)", code: "VALIDATION" }, 400);
    }
    if (data.imageUrl && !/^https?:\/\/.{4,490}$/.test(String(data.imageUrl))) return c.json({ error: "Invalid imageUrl (http(s) URL)", code: "VALIDATION" }, 400);

    let product;
    if (id) {
      // check existing belongs to same shop
      const existing = await prisma.product.findUnique({ where: { id } });
      if (existing && (existing as any).shopId && (existing as any).shopId !== shopId && user.role !== "SUPER_ADMIN") {
        return c.json({ error: "Forbidden — cannot upsert product of another shop", code: "FORBIDDEN" }, 403);
      }
      product = await prisma.product.upsert({
        where: { id },
        update: data as any,
        create: { id, ...(data as any) },
      });
    } else {
      product = await prisma.product.create({ data: data as any });
    }

    return c.json({ product }, 201);
  } catch (e) {
    console.error("[POST /products]", e);
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/products/batch — CSV import fast path (≤500 rows, single tx).
// Validates all rows first (no partial writes); per-row errors returned with index.
products.post("/batch", async (c) => {
  try {
    if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
    const user = (c as any).get("user" as any) as any;
    const body = await c.req.json();
    const { getShopScope: gss } = await import("../lib/shopScope.js");
    const { shopId: ctxShop } = gss(c);
    let shopId: string | null = ctxShop ?? user?.shopId ?? null;
    if (user.role === "SUPER_ADMIN" && (body as any).shopId) shopId = String((body as any).shopId);
    if (!shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
    if (user.role === "SUPER_ADMIN" && !shopId) return c.json({ error: "shopId required for SUPER_ADMIN", code: "SHOP_REQUIRED" }, 400);

    const items = (body as any).items;
    if (!Array.isArray(items) || items.length === 0) return c.json({ error: "items[] required", code: "VALIDATION" }, 400);
    if (items.length > 500) return c.json({ error: "Max 500 rows per batch", code: "VALIDATION" }, 400);

    const { parseMoney: pm, MAX_MONEY: MM } = await import("../lib/money.js");
    const errors: Array<{ index: number; error: string }> = [];
    const prepared: Array<Record<string, unknown>> = [];
    const seenBarcodes = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      const r = items[i] as any;
      const name = String(r.name ?? "").trim();
      const category = String(r.category ?? "").trim();
      if (!name || !category) { errors.push({ index: i, error: "name and category required" }); continue; }
      const cost = pm(r.costPrice);
      if (r.costPrice == null || isNaN(cost) || cost < 0 || cost > MM) { errors.push({ index: i, error: "invalid costPrice" }); continue; }
      const loose = Boolean(r.is_loose);
      let rate: number | null = null;
      let prc: number | null = null;
      if (loose) {
        rate = pm(r.rate_per_kg);
        if (r.rate_per_kg == null || isNaN(rate) || rate <= 0 || rate > MM) { errors.push({ index: i, error: "rate_per_kg required for loose" }); continue; }
      } else {
        prc = pm(r.price);
        if (r.price == null || isNaN(prc) || prc < 0 || prc > MM) { errors.push({ index: i, error: "price required for packaged" }); continue; }
      }
      const barcode = r.barcode ? String(r.barcode).trim() : null;
      if (barcode) {
        if (seenBarcodes.has(barcode)) { errors.push({ index: i, error: `duplicate barcode in batch: ${barcode}` }); continue; }
        seenBarcodes.add(barcode);
      }
      const sq = r.stockQuantity != null ? Number(r.stockQuantity) : 100;
      const lt = r.lowStockThreshold != null ? Number(r.lowStockThreshold) : 10;
      if (isNaN(sq) || sq < 0) { errors.push({ index: i, error: "stockQuantity must be >=0" }); continue; }
      if (isNaN(lt) || lt < 0) { errors.push({ index: i, error: "lowStockThreshold must be >=0" }); continue; }
      const img = r.imageUrl != null && String(r.imageUrl).trim() !== "" ? String(r.imageUrl).trim().slice(0, 500) : null;
      if (img && !/^https?:\/\/.{4,490}$/.test(img)) { errors.push({ index: i, error: "invalid imageUrl (http(s) URL)" }); continue; }
      prepared.push({
        shopId,
        name, category,
        is_loose: loose,
        rate_per_kg: rate,
        barcode,
        price: prc,
        costPrice: cost,
        unit: r.unit ? String(r.unit) : "pcs",
        preset_weights: Array.isArray(r.preset_weights) ? r.preset_weights.map(Number).filter((n: number) => !isNaN(n)) : [],
        preset_prices: Array.isArray(r.preset_prices) ? r.preset_prices.map((v: unknown) => pm(v)).filter((n: number) => !isNaN(n)) : [],
        stockQuantity: sq,
        lowStockThreshold: lt,
        imageUrl: img,
      });
    }
    if (errors.length) return c.json({ error: "Batch validation failed", code: "VALIDATION", errors }, 400);
    // DB barcode clash check in one query
    if (seenBarcodes.size) {
      const existing = await prisma.product.findMany({ where: { shopId: shopId!, barcode: { in: [...seenBarcodes] }, deletedAt: null } as any, select: { barcode: true } });
      if (existing.length) {
        return c.json({ error: "Barcode already exists in this shop", code: "BARCODE_TAKEN", barcodes: existing.map((e: any) => e.barcode) }, 409);
      }
    }
    const created = await prisma.$transaction(async (tx) => {
      const out = [];
      for (const d of prepared) out.push(await tx.product.create({ data: d as any }));
      return out;
    });
    try {
      const { invalidateAnalyticsCache } = await import("./analytics.js");
      invalidateAnalyticsCache();
    } catch { /* best-effort */ }
    return c.json({ products: created, count: created.length }, 201);
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// PATCH /api/products/:id — whitelist to prevent mutating id/createdAt/deletedAt
products.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const user = (c as any).get("user" as any) as any;
  const shopId = ((c as any).get("shopId" as any) as string | null) || user?.shopId || null;
  try {
    if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing || (existing as any).deletedAt) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (shopId && (existing as any).shopId && (existing as any).shopId !== shopId && user.role !== "SUPER_ADMIN") {
      return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    }

    const body = await c.req.json();
    const allowed: Record<string, unknown> = {};
    const fields = ["name", "is_loose", "rate_per_kg", "barcode", "price", "costPrice", "unit", "category", "preset_weights", "preset_prices", "stockQuantity", "lowStockThreshold", "isOnline", "onlinePrice", "imageUrl"] as const;
    for (const k of fields) if (k in body) allowed[k] = (body as Record<string, unknown>)[k];

    if (allowed.costPrice != null) {
      const cp = parseMoney(allowed.costPrice);
      if (isNaN(cp) || cp < 0 || cp > MAX_MONEY) return c.json({ error: "costPrice must be >=0 (max 2 decimals)", code: "VALIDATION" }, 400);
      allowed.costPrice = cp;
    }
    if (allowed.price != null) {
      const p = parseMoney(allowed.price as number);
      if (isNaN(p) || p < 0 || p > MAX_MONEY) return c.json({ error: "Invalid price (max 2 decimals)", code: "VALIDATION" }, 400);
      allowed.price = p;
    }
    if (allowed.rate_per_kg != null) {
      const r = parseMoney(allowed.rate_per_kg as number);
      if (isNaN(r) || r <= 0 || r > MAX_MONEY) return c.json({ error: "Invalid rate_per_kg (max 2 decimals)", code: "VALIDATION" }, 400);
      allowed.rate_per_kg = r;
    }
    if (allowed.stockQuantity != null) {
      const sq = Number(allowed.stockQuantity as number);
      if (isNaN(sq) || sq < 0) return c.json({ error: "stockQuantity must be >=0", code: "VALIDATION" }, 400);
      allowed.stockQuantity = sq;
    }
    if (allowed.lowStockThreshold != null) {
      const lt = Number(allowed.lowStockThreshold as number);
      if (isNaN(lt) || lt < 0) return c.json({ error: "lowStockThreshold must be >= 0", code: "VALIDATION" }, 400);
      allowed.lowStockThreshold = lt;
    }
    if (allowed.name != null) allowed.name = String(allowed.name).trim();
    if (allowed.category != null) allowed.category = String(allowed.category);
    if (allowed.isOnline != null) allowed.isOnline = Boolean(allowed.isOnline);
    if (allowed.onlinePrice !== undefined) {
      if (allowed.onlinePrice == null || String(allowed.onlinePrice).trim() === "") allowed.onlinePrice = null;
      else {
        const op = parseMoney(allowed.onlinePrice);
        if (isNaN(op) || op < 0 || op > MAX_MONEY) return c.json({ error: "Invalid onlinePrice (max 2 decimals)", code: "VALIDATION" }, 400);
        allowed.onlinePrice = op;
      }
    }
    if (allowed.imageUrl !== undefined) {
      if (!allowed.imageUrl) allowed.imageUrl = null;
      else {
        const u = String(allowed.imageUrl).trim().slice(0, 500);
        if (!/^https?:\/\/.{4,490}$/.test(u)) return c.json({ error: "Invalid imageUrl (http(s) URL)", code: "VALIDATION" }, 400);
        allowed.imageUrl = u;
      }
    }
    if (allowed.barcode != null) allowed.barcode = allowed.barcode ? String(allowed.barcode).trim() : null;
    if (allowed.unit != null) allowed.unit = String(allowed.unit);
    if (allowed.preset_weights != null) allowed.preset_weights = Array.isArray(allowed.preset_weights) ? (allowed.preset_weights as unknown[]).map(Number).filter((n) => !isNaN(n)) : [];
    if (allowed.preset_prices != null) allowed.preset_prices = Array.isArray(allowed.preset_prices) ? (allowed.preset_prices as unknown[]).map((v) => parseMoney(v)).filter((n) => !isNaN(n)) : [];

    if (Object.keys(allowed).length === 0) return c.json({ error: "No valid fields to update", code: "VALIDATION" }, 400);

    // Barcode uniqueness guard per shop
    if (allowed.barcode) {
      const trimmed = String(allowed.barcode);
      const dup = await prisma.product.findFirst({ where: { barcode: trimmed, shopId: (existing as any).shopId, deletedAt: null } as any });
      if (dup && (dup as any).id !== id) return c.json({ error: "Barcode already exists in this shop", code: "BARCODE_TAKEN" }, 409);
    }

    const product = await prisma.product.update({ where: { id }, data: allowed as any });
    return c.json({ product });
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// DELETE /api/products/:id — always soft delete
products.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const user = (c as any).get("user" as any) as any;
  const shopId = ((c as any).get("shopId" as any) as string | null) || user?.shopId || null;
  try {
    if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if ((existing as any).deletedAt) return c.json({ error: "Already deleted", code: "CONFLICT" }, 409);
    if (shopId && (existing as any).shopId && (existing as any).shopId !== shopId && user.role !== "SUPER_ADMIN") {
      return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    }
    // Check if product has orderItems (history) — still allow soft delete
    const product = await prisma.product.update({ where: { id }, data: { deletedAt: new Date() } as any });
    return c.json({ success: true, softDeleted: true, product });
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/products/:id/restore
products.post("/:id/restore", async (c) => {
  const id = c.req.param("id");
  const user = (c as any).get("user" as any) as any;
  const shopId = ((c as any).get("shopId" as any) as string | null) || user?.shopId || null;
  try {
    if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (!(existing as any).deletedAt) return c.json({ product: existing, message: "Already active" });
    if (shopId && (existing as any).shopId && (existing as any).shopId !== shopId && user.role !== "SUPER_ADMIN") {
      return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    }
    // Active-only uniqueness: refuse restore if another active product took the barcode
    if ((existing as any).barcode) {
      const clash = await prisma.product.findFirst({
        where: { shopId: (existing as any).shopId, barcode: (existing as any).barcode, deletedAt: null } as any,
      });
      if (clash && (clash as any).id !== id) {
        return c.json({ error: "Barcode already used by another active product", code: "BARCODE_TAKEN" }, 409);
      }
    }
    const product = await prisma.product.update({ where: { id }, data: { deletedAt: null } as any });
    return c.json({ product });
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    if (appErr.code === "CONFLICT") return c.json({ error: "Barcode already used by another active product", code: "BARCODE_TAKEN" }, 409);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// ============================================================================
// Product Batches — expiry / MRP / cost tracking per received lot
// ============================================================================

// GET /api/products/batches?productId=&shopId=&activeOnly=1
products.get("/batches", async (c) => {
  const user = (c as any).get("user") as any;
  const { shopId } = getShopScope(c);
  const productId = c.req.query("productId");
  const activeOnly = c.req.query("activeOnly") !== "0";
  try {
    if (!shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
    const where: Record<string, unknown> = {};
    if (shopId) where.shopId = shopId;
    if (productId) where.productId = productId;
    if (activeOnly) where.deletedAt = null;
    const batches = await prisma.productBatch.findMany({
      where,
      include: { product: { select: { id: true, name: true, is_loose: true, rate_per_kg: true, price: true, unit: true } } },
      orderBy: [{ expiryDate: "asc" }, { createdAt: "desc" }],
    });
    return c.json({ batches });
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/products/batches — receive stock into a new batch
products.post("/batches", async (c) => {
  if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
  const user = (c as any).get("user") as any;
  const { shopId } = getShopScope(c);
  try {
    if (!shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);
    if (user.role === "SUPER_ADMIN" && !shopId) return c.json({ error: "shopId required for SUPER_ADMIN", code: "SHOP_REQUIRED" }, 400);

    const body = await c.req.json();
    const productId = String(body.productId ?? "");
    const { batchNo, expiryDate, mrp, costPrice, quantity } = validateBatchInput(body as Record<string, unknown>);

    // Verify product exists and belongs to shop
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product || product.deletedAt) return c.json({ error: "Product not found", code: "NOT_FOUND" }, 404);
    if (product.shopId !== shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Forbidden — product belongs to another shop", code: "FORBIDDEN" }, 403);

    const expiry = parseExpiry(expiryDate);

    const batch = await prisma.$transaction(async (tx) => {
      const created = await tx.productBatch.create({
        data: {
          productId,
          shopId: shopId!,
          batchNo,
          expiryDate: expiry ?? undefined,
          mrp: mrp ?? undefined,
          costPrice,
          quantity,
          receivedAt: new Date(),
        },
      });
      // Increment product stockQuantity
      await tx.product.update({
        where: { id: productId },
        data: { stockQuantity: { increment: quantity } },
      });
      return created;
    });

    try {
      const { invalidateAnalyticsCache } = await import("./analytics.js");
      invalidateAnalyticsCache();
    } catch { /* best-effort */ }
    return c.json({ batch }, 201);
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// PATCH /api/products/batches/:id — update batch fields
products.patch("/batches/:id", async (c) => {
  if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
  const user = (c as any).get("user") as any;
  const { shopId } = getShopScope(c);
  const id = c.req.param("id");
  try {
    const existing = await prisma.productBatch.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) return c.json({ error: "Batch not found", code: "NOT_FOUND" }, 404);
    if (existing.shopId !== shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

    const body = await c.req.json();
    const data: Record<string, unknown> = {};
    if (body.batchNo !== undefined) {
      const bn = String(body.batchNo).trim();
      if (!bn) return c.json({ error: "batchNo required", code: "VALIDATION" }, 400);
      data.batchNo = bn;
    }
    if (body.expiryDate !== undefined) {
      const exp = parseExpiry(body.expiryDate);
      data.expiryDate = exp ?? null;
    }
    if (body.mrp !== undefined) {
      if (body.mrp == null || String(body.mrp).trim() === "") data.mrp = null;
      else {
        const v = parseMoney(body.mrp);
        if (isNaN(v) || v < 0) return c.json({ error: "Invalid mrp", code: "VALIDATION" }, 400);
        data.mrp = v;
      }
    }
    if (body.costPrice !== undefined) {
      const cp = parseMoney(body.costPrice);
      if (isNaN(cp) || cp < 0) return c.json({ error: "Invalid costPrice", code: "VALIDATION" }, 400);
      data.costPrice = cp;
    }
    if (body.quantity !== undefined) {
      const q = Number(body.quantity);
      if (isNaN(q) || q < 0) return c.json({ error: "quantity must be >=0", code: "VALIDATION" }, 400);
      data.quantity = q;
    }
    if (Object.keys(data).length === 0) return c.json({ error: "No valid fields", code: "VALIDATION" }, 400);

    const batch = await prisma.productBatch.update({ where: { id }, data });
    return c.json({ batch });
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// DELETE /api/products/batches/:id — soft delete (only if no transfer items reference it)
products.delete("/batches/:id", async (c) => {
  if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
  const user = (c as any).get("user") as any;
  const { shopId } = getShopScope(c);
  const id = c.req.param("id");
  try {
    const existing = await prisma.productBatch.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) return c.json({ error: "Batch not found", code: "NOT_FOUND" }, 404);
    if (existing.shopId !== shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

    // Block if referenced by any stock transfer item
    const refs = await prisma.stockTransferItem.findFirst({ where: { batchId: id } });
    if (refs) return c.json({ error: "Batch is referenced by a stock transfer — cannot delete", code: "BATCH_REFERENCED" }, 409);

    const batch = await prisma.productBatch.update({ where: { id }, data: { deletedAt: new Date() } });
    return c.json({ success: true, softDeleted: true, batch });
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

// POST /api/products/batches/:id/restore
products.post("/batches/:id/restore", async (c) => {
  if (await staffInventoryDenied(c)) return c.json({ error: "Forbidden — inventory access not granted by owner", code: "FORBIDDEN" }, 403);
  const user = (c as any).get("user") as any;
  const { shopId } = getShopScope(c);
  const id = c.req.param("id");
  try {
    const existing = await prisma.productBatch.findUnique({ where: { id } });
    if (!existing) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (!existing.deletedAt) return c.json({ batch: existing, message: "Already active" });
    if (existing.shopId !== shopId && user.role !== "SUPER_ADMIN") return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    const batch = await prisma.productBatch.update({ where: { id }, data: { deletedAt: null } });
    return c.json({ batch });
  } catch (e) {
    const { toAppError } = await import("../lib/errors.js");
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 404 | 409 | 500 | 503);
  }
});

export default products;
