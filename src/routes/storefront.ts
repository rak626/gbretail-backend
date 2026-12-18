// Public storefront API — online customer frontend talks to the same core backend.
// POS (staff) uses authed /api/*; online customers use these public /api/store/* routes.
// Same tables (Shop/Product/Customer/Order), so POS sees online customers/orders automatically.
// - Catalog never leaks costPrice.
// - Prices are resolved server-side from onlinePrice ?? price/rate_per_kg.
// - Customer auth is email/phone + password on the shared Customer row (passwordHash NULL = POS-only).
import { Hono } from "hono";
import { setCookie, getCookie, deleteCookie } from "hono/cookie";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { prisma } from "../lib/prisma.js";
import { config } from "../config.js";
import { normalizePhone, normalizeEmail } from "../lib/normalize.js";
import { round2, dec } from "../lib/money.js";
import { toAppError, AppError } from "../lib/errors.js";
import { getIdempotencyKey, isValidIdempotencyKey, fingerprint } from "../lib/idempotency.js";
import { resolveCheckoutLines } from "../lib/storefront-checkout.js";
import { resolveOpenAlerts } from "../lib/stockAlerts.js";
import { allocateShopBatches, decrementShopStock, restoreOrderItemStock } from "../lib/stock.js";

const store = new Hono();

// Global online identity — one account across all shops (fresh start: legacy
// per-shop Customer logins were retired; old CUSTOMER tokens fail closed here).
type OnlineUserJwt = { onlineUserId: string; role: "ONLINE_USER"; email: string | null; name: string };

function signOnlineToken(p: OnlineUserJwt): string {
  return jwt.sign(p as object, config.jwtAccessSecret, { expiresIn: "7d" } as jwt.SignOptions);
}

function getCustomerToken(c: any): string | null {
  const h = c.req.header("authorization") || c.req.header("Authorization") || "";
  if (h) {
    const parts = h.split(" ");
    if (parts.length === 2 && parts[0].toLowerCase() === "bearer") return parts[1];
  }
  try {
    const fromCookie = getCookie(c, "customerToken");
    if (fromCookie) return fromCookie;
  } catch { /* ignore */ }
  return null;
}

function sanitizeOnlineUser(r: any) {
  return { id: r.id, name: r.name, phone: r.phone, email: r.email, address: r.address ?? null };
}

async function requireCustomerAuth(c: any, next: any) {
  const token = getCustomerToken(c);
  if (!token) return c.json({ error: "Login required", code: "UNAUTHORIZED" }, 401);
  try {
    const p = jwt.verify(token, config.jwtAccessSecret) as any;
    if (!p?.onlineUserId || p?.role !== "ONLINE_USER") throw new Error("bad payload");
    const row: any = await prisma.onlineUser.findUnique({ where: { id: p.onlineUserId } });
    if (!row) return c.json({ error: "Account not found", code: "ACCOUNT_DISABLED" }, 401);
    c.set("customer", { id: row.id, email: row.email, name: row.name, phone: row.phone, address: row.address ?? null });
    await next();
  } catch (e) {
    const msg = e instanceof Error ? e.message : "";
    if (msg.includes("expired")) return c.json({ error: "Session expired — login again", code: "TOKEN_EXPIRED" }, 401);
    return c.json({ error: "Invalid session — login again", code: "UNAUTHORIZED" }, 401);
  }
}

async function hashPw(plain: string): Promise<string> {
  const salt = await bcrypt.genSalt(config.bcryptRounds);
  return bcrypt.hash(plain, salt);
}

function publicShop(s: any) {
  return {
    id: s.id, code: s.code, name: s.name, address: s.address, city: s.city,
    phone: s.phone, email: s.email ?? null, pickupEnabled: s.pickupEnabled, deliveryEnabled: s.deliveryEnabled,
    codEnabled: s.codEnabled, deliveryFee: dec(s.deliveryFee), freeDeliveryAbove: s.freeDeliveryAbove != null ? dec(s.freeDeliveryAbove) : null,
    minOrderAmount: dec(s.minOrderAmount), onlineNote: s.onlineNote, avgPrepMinutes: s.avgPrepMinutes ?? null,
  };
}

// Public ShopProduct projection for storefront listings — mirrors
// gbretail-catalog's OnlineStoreService.publicProduct (never leaks costPrice).
function publicShopProduct(sp: any) {
  const mp = sp.masterProduct ?? {};
  const loose = !!mp.is_loose;
  const price = sp.shopPrice != null ? dec(sp.shopPrice) : mp.basePrice != null ? dec(mp.basePrice) : null;
  const online = sp.onlinePrice != null ? dec(sp.onlinePrice) : null;
  return {
    id: sp.id,
    shopId: sp.shopId,
    name: mp.name ?? sp.id,
    category: mp.category ?? null,
    unit: mp.unit ?? "pcs",
    is_loose: loose,
    price,
    rate_per_kg: loose ? price : null,
    onlinePrice: online,
    effectivePrice: online ?? price ?? 0,
    imageUrl: mp.imageUrl ?? null,
    stockQuantity: Math.floor(dec(sp.stockQuantity)),
    barcode: sp.shopBarcode ?? mp.barcode ?? null,
    brand: mp.brand ?? null,
    lowStockThreshold: dec(sp.lowStockThreshold),
    preset_weights: (mp.preset_weights ?? []).map((v: unknown) => dec(v)),
    preset_prices: (mp.preset_prices ?? []).map((v: unknown) => dec(v)),
  };
}

async function ensureOnlineShop(shopId: string) {
  const shop: any = await prisma.shop.findUnique({ where: { id: shopId } });
  if (!shop || shop.deletedAt || !shop.isActive) throw new AppError(404, "Shop not found", "NOT_FOUND");
  if (!shop.isOnlineEnabled) throw new AppError(403, "Online ordering is disabled for this shop", "ONLINE_DISABLED");
  return shop;
}

// Brand-level online config: one online presence for gbretail, fulfilled from
// one default shop over that shop's physical stock. Never per-shop settings.
async function getOnlineConfig() {
  const setting: any = await prisma.onlineSetting.findUnique({ where: { id: "main" } });
  if (!setting || !setting.isEnabled) throw new AppError(403, "Online ordering is disabled", "ONLINE_DISABLED");
  if (!setting.defaultShopId) throw new AppError(409, "Online fulfilment shop is not configured", "NO_FULFILMENT_SHOP");
  const shop: any = await prisma.shop.findUnique({ where: { id: setting.defaultShopId } });
  if (!shop || shop.deletedAt || !shop.isActive) throw new AppError(409, "Online fulfilment shop is unavailable", "NO_FULFILMENT_SHOP");
  return { setting, shop };
}

// GET /api/store/cities — distinct cities with online-enabled shops
store.get("/cities", async (c) => {
  try {
    const rows = await prisma.shop.findMany({
      where: { deletedAt: null, isActive: true, isOnlineEnabled: true },
      select: { city: true },
    });
    const set = new Map<string, number>();
    for (const r of rows) {
      const city = (r.city ?? "").trim();
      if (!city) continue;
      set.set(city, (set.get(city) ?? 0) + 1);
    }
    const cities = [...set.entries()].map(([city, shops]) => ({ city, shops })).sort((a, b) => a.city.localeCompare(b.city));
    return c.json({ cities });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// GET /api/store/shops?city=
store.get("/shops", async (c) => {
  try {
    const city = (c.req.query("city") ?? "").trim();
    const where: any = { deletedAt: null, isActive: true, isOnlineEnabled: true };
    if (city) where.city = { equals: city, mode: "insensitive" };
    const shops = await prisma.shop.findMany({ where, orderBy: { name: "asc" }, take: 100 });
    return c.json({ shops: shops.map(publicShop) });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// GET /api/store/shops/:id
store.get("/shops/:id", async (c) => {
  try {
    const shop: any = await prisma.shop.findUnique({ where: { id: c.req.param("id") } });
    if (!shop || shop.deletedAt || !shop.isActive) return c.json({ error: "Shop not found", code: "NOT_FOUND" }, 404);
    if (!shop.isOnlineEnabled) return c.json({ error: "Online ordering is disabled for this shop", code: "ONLINE_DISABLED" }, 403);
    // Same ShopProduct/MasterProduct projection as the listing endpoint —
    // categories come from the master catalog, never the legacy Product row.
    const listed = await prisma.shopProduct.findMany({
      where: {
        shopId: shop.id,
        deletedAt: null,
        isEnabled: true,
        isOnline: true,
        masterProduct: { deletedAt: null, isActive: true },
      },
      select: { masterProduct: { select: { category: true } } },
    });
    const categories = [...new Set(listed.map((sp) => sp.masterProduct.category).filter((cat): cat is string => !!cat))]
      .sort((a, b) => a.localeCompare(b));
    return c.json({ shop: publicShop(shop), categories });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// GET /api/store/shops/:id/products?search&category&limit&page
// Serves the ShopProduct catalog (master-product join) — same contract and
// filter semantics as gbretail-catalog's OnlineStoreService.products().
store.get("/shops/:id/products", async (c) => {
  try {
    const shopId = c.req.param("id");
    await ensureOnlineShop(shopId);
    const search = (c.req.query("search") ?? "").trim();
    const category = c.req.query("category") ?? "All";
    const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "60", 10) || 60, 1), 100);
    const page = Math.max(parseInt(c.req.query("page") ?? "1", 10) || 1, 1);
    const where: any = {
      shopId,
      deletedAt: null,
      isEnabled: true,
      isOnline: true,
      stockQuantity: { gt: 0 },
      masterProduct: { deletedAt: null, isActive: true },
    };
    if (search) {
      where.OR = [
        { masterProduct: { name: { contains: search, mode: "insensitive" } } },
        { masterProduct: { barcode: { contains: search, mode: "insensitive" } } },
        { shopBarcode: { contains: search, mode: "insensitive" } },
      ];
    }
    if (category && category !== "All") {
      where.masterProduct = {
        ...where.masterProduct,
        ...(category === "Loose Items" ? { is_loose: true } : { category }),
      };
    }
    const [items, total] = await Promise.all([
      prisma.shopProduct.findMany({
        where,
        include: { masterProduct: true },
        orderBy: { masterProduct: { name: "asc" } },
        take: limit,
        skip: (page - 1) * limit,
      }),
      prisma.shopProduct.count({ where }),
    ]);
    return c.json({ products: (items as any[]).map(publicShopProduct), total, page, limit });
  } catch (e) {
    if (e instanceof AppError) return c.json({ error: e.message, code: e.code }, e.status as 403 | 404);
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// --- Brand storefront (one catalog, one online price, one fulfilment shop) ---

function publicListing(l: any, stockQuantity: number) {
  const mp = l.masterProduct ?? {};
  const loose = !!mp.is_loose;
  const price = l.price != null ? dec(l.price) : null;
  const rate = l.ratePerKg != null ? dec(l.ratePerKg) : null;
  return {
    id: l.id,
    masterProductId: l.masterProductId,
    name: mp.name ?? l.id,
    category: mp.category ?? null,
    brand: mp.brand ?? null,
    unit: mp.unit ?? "pcs",
    is_loose: loose,
    price,
    rate_per_kg: loose ? rate : null,
    effectivePrice: loose ? rate : price,
    imageUrl: l.imageUrl ?? mp.imageUrl ?? null,
    description: l.description ?? null,
    barcode: mp.barcode ?? null,
    stockQuantity: Math.floor(stockQuantity),
    preset_weights: (mp.preset_weights ?? []).map((v: unknown) => dec(v)),
    preset_prices: (mp.preset_prices ?? []).map((v: unknown) => dec(v)),
  };
}

async function stockByMaster(shopId: string, masterIds: string[]) {
  if (!masterIds.length) return new Map<string, number>();
  const rows = await prisma.shopProduct.findMany({
    where: { shopId, masterProductId: { in: masterIds }, deletedAt: null },
    select: { masterProductId: true, stockQuantity: true },
  });
  return new Map(rows.map((r) => [r.masterProductId, dec(r.stockQuantity)]));
}

// GET /api/store/config — brand online settings + categories.
store.get("/config", async (c) => {
  try {
    const { setting, shop } = await getOnlineConfig();
    const listed = await prisma.onlineListing.findMany({
      where: { isEnabled: true, masterProduct: { deletedAt: null, isActive: true } },
      select: { masterProduct: { select: { category: true } } },
    });
    const categories = [...new Set(listed.map((l) => l.masterProduct.category).filter((x): x is string => !!x))]
      .sort((a, b) => a.localeCompare(b));
    return c.json({
      store: {
        brand: "gbretail",
        name: shop.name,
        address: shop.address,
        city: shop.city,
        phone: shop.phone,
        email: shop.email ?? null,
        pickupEnabled: setting.pickupEnabled,
        deliveryEnabled: setting.deliveryEnabled,
        codEnabled: setting.codEnabled,
        upiEnabled: setting.upiEnabled,
        deliveryFee: dec(setting.deliveryFee),
        freeDeliveryAbove: setting.freeDeliveryAbove != null ? dec(setting.freeDeliveryAbove) : null,
        minOrderAmount: dec(setting.minOrderAmount),
        onlineNote: setting.onlineNote,
        avgPrepMinutes: setting.avgPrepMinutes ?? null,
      },
      categories,
    });
  } catch (e) {
    if (e instanceof AppError) return c.json({ error: e.message, code: e.code }, e.status as 403 | 409);
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// GET /api/store/products?search&category&limit&page
store.get("/products", async (c) => {
  try {
    const { shop } = await getOnlineConfig();
    const search = (c.req.query("search") ?? "").trim();
    const category = c.req.query("category") ?? "All";
    const limit = Math.min(Math.max(parseInt(c.req.query("limit") ?? "60", 10) || 60, 1), 100);
    const page = Math.max(parseInt(c.req.query("page") ?? "1", 10) || 1, 1);

    const masterWhere: any = {
      deletedAt: null,
      isActive: true,
      // Stock is shared with the fulfilment shop; don't show what can't ship.
      shopProducts: { some: { shopId: shop.id, deletedAt: null, stockQuantity: { gt: 0 } } },
    };
    if (search) {
      masterWhere.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { barcode: { contains: search, mode: "insensitive" } },
      ];
    }
    if (category && category !== "All") {
      if (category === "Loose Items") masterWhere.is_loose = true;
      else masterWhere.category = category;
    }
    const where = { isEnabled: true, masterProduct: masterWhere };

    const [rows, total] = await Promise.all([
      prisma.onlineListing.findMany({
        where,
        include: { masterProduct: true },
        orderBy: { masterProduct: { name: "asc" } },
        take: limit,
        skip: (page - 1) * limit,
      }),
      prisma.onlineListing.count({ where }),
    ]);
    const stock = await stockByMaster(shop.id, rows.map((r) => r.masterProductId));
    return c.json({
      products: rows.map((r) => publicListing(r, stock.get(r.masterProductId) ?? 0)),
      total,
      page,
      limit,
    });
  } catch (e) {
    if (e instanceof AppError) return c.json({ error: e.message, code: e.code }, e.status as 403 | 409);
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// GET /api/store/products/:id — listing id or master product id.
store.get("/products/:id", async (c) => {
  try {
    const { shop } = await getOnlineConfig();
    const id = c.req.param("id");
    const row = await prisma.onlineListing.findFirst({
      where: {
        isEnabled: true,
        OR: [{ id }, { masterProductId: id }],
        masterProduct: { deletedAt: null, isActive: true },
      },
      include: { masterProduct: true },
    });
    if (!row) return c.json({ error: "Product not found", code: "NOT_FOUND" }, 404);
    const stock = await stockByMaster(shop.id, [row.masterProductId]);
    const qty = stock.get(row.masterProductId) ?? 0;
    if (qty <= 0) return c.json({ error: "Product is out of stock", code: "OUT_OF_STOCK" }, 404);
    return c.json({ product: publicListing(row, qty) });
  } catch (e) {
    if (e instanceof AppError) return c.json({ error: e.message, code: e.code }, e.status as 403 | 409);
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// POST /api/store/register {name,phone,email,password,address?} — global account, no shop.
store.post("/register", async (c) => {
  try {
    const body: any = await c.req.json();
    const name = String(body.name ?? "").trim().slice(0, 80);
    const phone = normalizePhone(body.phone);
    const email = normalizeEmail(body.email);
    const address = body.address ? String(body.address).trim().slice(0, 500) : null;
    const password = String(body.password ?? "");
    if (!name) return c.json({ error: "Name required", code: "VALIDATION" }, 400);
    if (!phone || !/^\d{10}$/.test(phone)) return c.json({ error: "Valid 10-digit phone required", code: "VALIDATION" }, 400);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.json({ error: "Valid email required", code: "VALIDATION" }, 400);
    if (password.length < 6 || password.length > 100) return c.json({ error: "Password must be 6-100 chars", code: "VALIDATION" }, 400);

    const phoneTaken: any = await prisma.onlineUser.findUnique({ where: { phone } });
    if (phoneTaken) return c.json({ error: "Phone already registered — login instead", code: "PHONE_TAKEN" }, 409);
    const emailTaken: any = await prisma.onlineUser.findUnique({ where: { email } });
    if (emailTaken) return c.json({ error: "Email already registered — login instead", code: "EMAIL_TAKEN" }, 409);

    // Cross-shop dedup: if this phone already exists as a POS customer at any shop,
    // offer to link instead of creating a duplicate online account.

    const created: any = await prisma.onlineUser.create({
      data: { name, phone, email, address, passwordHash: await hashPw(password) },
    });
    const token = signOnlineToken({ onlineUserId: created.id, role: "ONLINE_USER", email: created.email, name: created.name });
    setCookie(c, "customerToken", token, { httpOnly: true, secure: config.isProduction, sameSite: "Lax", path: "/", maxAge: 7 * 24 * 60 * 60 });
    return c.json({ accessToken: token, user: sanitizeOnlineUser(created) }, 201);
  } catch (e) {
    if (e instanceof AppError) return c.json({ error: e.message, code: e.code }, e.status as 400 | 403 | 404 | 409);
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// POST /api/store/login {email|phone, password} — global lookup, no shop.
store.post("/login", async (c) => {
  try {
    const body: any = await c.req.json();
    const password = String(body.password ?? "");
    if (!password) return c.json({ error: "Password required", code: "VALIDATION" }, 400);
    const email = normalizeEmail(body.email);
    const phone = normalizePhone(body.phone ?? body.email);
    let row: any = null;
    if (email && email.includes("@")) row = await prisma.onlineUser.findUnique({ where: { email } });
    if (!row && phone) row = await prisma.onlineUser.findUnique({ where: { phone } });
    if (!row) return c.json({ error: "Invalid credentials", code: "UNAUTHORIZED" }, 401);
    const ok = await bcrypt.compare(password, row.passwordHash);
    if (!ok) return c.json({ error: "Invalid credentials", code: "UNAUTHORIZED" }, 401);
    const token = signOnlineToken({ onlineUserId: row.id, role: "ONLINE_USER", email: row.email, name: row.name });
    setCookie(c, "customerToken", token, { httpOnly: true, secure: config.isProduction, sameSite: "Lax", path: "/", maxAge: 7 * 24 * 60 * 60 });
    return c.json({ accessToken: token, user: sanitizeOnlineUser(row) });
  } catch (e) {
    if (e instanceof AppError) return c.json({ error: e.message, code: e.code }, e.status as 400 | 403 | 404);
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

store.post("/logout", async (c) => {
  deleteCookie(c, "customerToken", { path: "/" });
  return c.json({ success: true });
});

store.get("/me", requireCustomerAuth as any, async (c) => {
  const cust: any = (c as any).get("customer");
  const row: any = await prisma.onlineUser.findUnique({ where: { id: cust.id } });
  if (!row) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
  return c.json({ user: sanitizeOnlineUser(row) });
});

function istDateParts(d = new Date()): { yyyy: string; mm: string; dd: string } {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = fmt.formatToParts(d);
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  return { yyyy: map.year, mm: map.month, dd: map.day };
}

// POST /api/store/orders
// Brand online order: price from OnlineListing, stock from the default shop.
// { items:[{listingId|masterProductId|shopProductId, qty}], fulfilment,
//   deliveryAddress?, deliveryPhone?, notes?, paymentMethod?: "cod"|"upi" }
store.post("/orders", requireCustomerAuth as any, async (c) => {
  let idemKey: string | null = null;
  let orderFingerprint: string | null = null;
  let orderShopId: string | null = null;
  try {
    const cust: any = (c as any).get("customer");
    const body: any = await c.req.json();
    const { setting, shop } = await getOnlineConfig();
    const shopId = shop.id;
    orderShopId = shopId;
    if (body.shopId && String(body.shopId) !== shopId) {
      return c.json({ error: "Online orders are fulfilled by the brand's store", code: "SHOP_MISMATCH" }, 409);
    }

    const items = body.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return c.json({ error: "items[1..50] required", code: "VALIDATION" }, 400);
    }
    const fulfilment = String(body.fulfilment ?? "pickup").toLowerCase();
    if (!["pickup", "delivery"].includes(fulfilment)) return c.json({ error: "fulfilment must be pickup|delivery", code: "VALIDATION" }, 400);
    if (fulfilment === "pickup" && !setting.pickupEnabled) return c.json({ error: "Pickup is disabled", code: "PICKUP_DISABLED" }, 403);
    if (fulfilment === "delivery" && !setting.deliveryEnabled) return c.json({ error: "Delivery is disabled", code: "DELIVERY_DISABLED" }, 403);
    const deliveryAddress = body.deliveryAddress ? String(body.deliveryAddress).trim().slice(0, 500) : null;
    const deliveryPhone = normalizePhone(body.deliveryPhone ?? cust.phone);
    if (fulfilment === "delivery" && !deliveryAddress) return c.json({ error: "deliveryAddress required for delivery", code: "VALIDATION" }, 400);

    // Online is UPI or cash on delivery. Khata never exists online.
    const paymentMethod = String(body.paymentMethod ?? "cod").toLowerCase();
    if (!["cod", "upi"].includes(paymentMethod)) return c.json({ error: "paymentMethod must be cod|upi", code: "VALIDATION" }, 400);
    if (paymentMethod === "cod" && !setting.codEnabled) return c.json({ error: "Cash on delivery is disabled", code: "COD_DISABLED" }, 403);
    if (paymentMethod === "upi" && !setting.upiEnabled) return c.json({ error: "UPI is disabled", code: "UPI_DISABLED" }, 403);

    idemKey = getIdempotencyKey(c, body);
    if (idemKey && !isValidIdempotencyKey(idemKey)) return c.json({ error: "Invalid Idempotency-Key", code: "INVALID_IDEMPOTENCY_KEY" }, 400);

    // Price comes only from the brand online catalog; stock rows come from the
    // fulfilment shop. Offline shop prices are never consulted here.
    const { lines, gross } = await resolveCheckoutLines(items, shopId);
    let deliveryFee = 0;
    if (fulfilment === "delivery") {
      const fee = dec(setting.deliveryFee);
      const freeAbove = setting.freeDeliveryAbove != null ? dec(setting.freeDeliveryAbove) : null;
      deliveryFee = freeAbove != null && gross >= freeAbove ? 0 : fee;
    }
    const total = round2(gross + deliveryFee);
    const minOrder = dec(setting.minOrderAmount);
    if (minOrder > 0 && total < minOrder) return c.json({ error: `Minimum order is ₹${minOrder.toFixed(2)}`, code: "MIN_ORDER" }, 422);

    orderFingerprint = idemKey
      ? fingerprint({ total, fulfilment, shopId, items: lines.map((l) => ({ listingId: l.listing.id, qty: l.qty, lineTotal: l.lineTotal })), customer: cust.id })
      : null;
    if (idemKey) {
      const dup: any = await prisma.order.findFirst({ where: { shopId, idempotencyKey: idemKey }, include: { items: true } });
      if (dup) {
        if (dup.idempotencyFingerprint && dup.idempotencyFingerprint !== orderFingerprint) {
          return c.json({ error: "Idempotency-Key already used for a different bill", code: "IDEMPOTENCY_KEY_REUSED" }, 422);
        }
        return c.json({ order: dup, idempotentReplay: true });
      }
    }

    const notes = body.notes ? String(body.notes).trim().slice(0, 500) : null;
    // Keep the per-shop POS customer row in sync: shop history, khata and
    // stats keep working, while onlineUserId links the brand account.
    let posCust: any = await prisma.customer.findFirst({ where: { shopId, phone: cust.phone, deletedAt: null } });
    if (!posCust) {
      posCust = await prisma.customer.create({
        data: { shopId, name: cust.name, phone: cust.phone, email: cust.email, address: cust.address ?? null, balance: 0 },
      });
    } else if ((!posCust.email && cust.email) || (!posCust.address && cust.address)) {
      posCust = await prisma.customer.update({
        where: { id: posCust.id },
        data: {
          ...(posCust.email ? {} : { email: cust.email }),
          ...(posCust.address ? {} : { address: cust.address }),
        },
      });
    }

    const order: any = await prisma.$transaction(async (tx: any) => {
      const seq = await tx.onlineOrderSeq.upsert({ where: { id: "main" }, update: { lastNo: { increment: 1 } }, create: { id: "main", lastNo: 1 } });
      const { yyyy, mm, dd } = istDateParts();
      const orderNumber = `WEB-${yyyy}${mm}${dd}-${String(seq.lastNo).padStart(4, "0")}`;
      const stockLines = lines.map((l) => ({ shopProductId: l.sp.id, qty: l.qty, name: l.listing.masterProduct.name }));
      const allocations = await allocateShopBatches(tx, stockLines);
      const created = await tx.order.create({
        data: {
          orderNumber, shopId, userId: null, total, discount: 0,
          paymentMethod: paymentMethod === "upi" ? "upi" : "cash",
          customerId: posCust.id, onlineUserId: cust.id, status: "pending",
          channel: "online", fulfilment, deliveryAddress, deliveryPhone, notes,
          ...(idemKey ? { idempotencyKey: idemKey, idempotencyFingerprint: orderFingerprint } : {}),
          items: {
            create: lines.map((l, i) => ({
              shopProductId: l.sp.id,
              shopProductBatchId: allocations[i].batchId,
              batchAllocations: allocations[i].allocations.length ? allocations[i].allocations : undefined,
              name: l.listing.masterProduct.name,
              price: l.unitPrice,
              unit: l.listing.masterProduct.unit ?? "pcs",
              quantity: l.listing.masterProduct.is_loose ? null : l.qty,
              weight: l.listing.masterProduct.is_loose ? l.qty : null,
              lineTotal: l.lineTotal, isCustom: false,
              costPrice: dec(l.sp.costPrice),
              category: l.listing.masterProduct.category ?? null,
            })),
          },
        },
        include: { items: true },
      });
      await decrementShopStock(tx, shopId, lines.map((l, i) => ({ shopProductId: l.sp.id, qty: l.qty, allocations: allocations[i].allocations })));
      const now = new Date();
      await tx.customer.update({ where: { id: posCust.id }, data: { totalSpent: { increment: total }, totalOrders: { increment: 1 }, lastOrderAt: now } });
      return created;
    });
    try {
      const { invalidateAnalyticsCache } = await import("./analytics.js");
      invalidateAnalyticsCache();
    } catch { /* best-effort */ }
    return c.json({ order }, 201);
  } catch (e) {
    if (e instanceof AppError) return c.json({ error: e.message, code: e.code }, e.status as 400 | 403 | 404 | 409 | 422);
    if (idemKey) {
      const msg = e instanceof Error ? e.message : "";
      if (msg.includes("P2002")) {
        try {
          const winner: any = await prisma.order.findFirst({ where: { shopId: orderShopId ?? undefined, idempotencyKey: idemKey }, include: { items: true } });
          if (winner) return c.json({ order: winner, idempotentReplay: true });
        } catch { /* fall through */ }
      }
    }
    console.error("[POST /store/orders]", e);
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// GET /api/store/orders/mine — all shops, one account.
store.get("/orders/mine", requireCustomerAuth as any, async (c) => {
  try {
    const cust: any = (c as any).get("customer");
    const limit = Math.min(parseInt(c.req.query("limit") ?? "20", 10) || 20, 50);
    const orders = await prisma.order.findMany({
      where: { onlineUserId: cust.id, deletedAt: null },
      include: { items: true, shop: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" }, take: limit,
    });
    return c.json({ orders });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

// POST /api/store/orders/:id/cancel (pending only, own orders)
store.post("/orders/:id/cancel", requireCustomerAuth as any, async (c) => {
  try {
    const cust: any = (c as any).get("customer");
    const id = c.req.param("id");
    const existing: any = await prisma.order.findUnique({ where: { id }, include: { items: true } });
    if (!existing || existing.deletedAt) return c.json({ error: "Order not found", code: "NOT_FOUND" }, 404);
    if (existing.onlineUserId !== cust.id) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    if (existing.status !== "pending") return c.json({ error: "Only pending orders can be cancelled", code: "NOT_CANCELLABLE" }, 409);
    const total = dec(existing.total);
    await prisma.$transaction(async (tx: any) => {
      await tx.order.update({ where: { id }, data: { status: "cancelled" } });
      for (const it of existing.items) {
        // Restores the exact FEFO split recorded at checkout (legacy rows fall
        // back to their single batch id), then resolves any low-stock alert.
        const spid = await restoreOrderItemStock(tx, it);
        if (spid) await resolveOpenAlerts(tx, String(existing.shopId), spid);
      }
      if (existing.customerId) {
        await tx.customer.updateMany({ where: { id: existing.customerId }, data: { totalSpent: { decrement: total }, totalOrders: { decrement: 1 } } });
      }
    });
    const updated = await prisma.order.findUnique({ where: { id }, include: { items: true } });
    return c.json({ order: updated });
  } catch (e) {
    const appErr = toAppError(e);
    return c.json({ error: appErr.message, code: appErr.code }, 500);
  }
});

export function sanitizeCustomerPublic(_r: unknown) {
  return null;
}

export default store;
