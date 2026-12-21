import type { Context, Next } from "hono";
import { verifyAccessToken, type JwtPayload } from "../lib/auth.js";
import { prisma } from "../lib/prisma.js";

export type AuthEnv = {
  Variables: {
    user: JwtPayload;
    shopId: string | null;
    userId: string;
    role: string;
  };
};

/** Brand-level online accounts: no shop, no counter. */
export function isOnlineRole(role: string | null | undefined): boolean {
  return role === "ONLINE_OWNER" || role === "ONLINE_STAFF";
}

function getTokenFromHeader(c: Context): string | null {
  const auth = c.req.header("authorization") || c.req.header("Authorization");
  if (!auth) return null;
  const parts = auth.split(" ");
  if (parts.length === 2 && parts[0].toLowerCase() === "bearer") return parts[1];
  return null;
}

function getTokenFromCookie(c: Context): string | null {
  const cookie = c.req.header("cookie");
  if (!cookie) return null;
  const m = cookie.match(/(?:^|;\s*)accessToken=([^;]+)/);
  if (m) return decodeURIComponent(m[1]);
  return null;
}

export async function requireAuth(c: Context, next: Next) {
  const token = getTokenFromHeader(c) || getTokenFromCookie(c);
  if (!token) {
    return c.json({ error: "Unauthorized — missing token", code: "UNAUTHORIZED" }, 401);
  }
  try {
    const payload = verifyAccessToken(token);
    if (!payload?.userId || !payload?.role) throw new Error("Invalid payload");
    // Deactivation + revocation take effect immediately — a disabled/deleted
    // account or a bumped tokenVersion cannot keep using unexpired tokens.
    // Disabled shops block their staff/owner on every call (super admin exempt).
    const row = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { isActive: true, deletedAt: true, role: true, shopId: true, tokenVersion: true, shop: { select: { isActive: true, deletedAt: true } } } as any,
    });
    if (!row || (row as any).deletedAt || !(row as any).isActive) {
      return c.json({ error: "Account disabled", code: "ACCOUNT_DISABLED" }, 403);
    }
    if ((payload.tv ?? 0) !== ((row as any).tokenVersion ?? 0)) {
      return c.json({ error: "Session revoked — login again", code: "SESSION_REVOKED" }, 401);
    }
    // Per-device logout: if the token carries a jti revoked via /logout, reject it.
    // Fail closed: DB errors → 503 (never allow a possibly-revoked token through).
    if ((payload as any).jti) {
      let sess: unknown = null;
      try {
        sess = await prisma.session.findUnique({ where: { jti: (payload as any).jti } });
      } catch {
        return c.json({ error: "Database unavailable — try again", code: "DB_NOT_CONFIGURED" }, 503);
      }
      if (sess && (sess as any).revokedAt) {
        return c.json({ error: "Session revoked — login again", code: "SESSION_REVOKED" }, 401);
      }
    }
    if ((row as any).role !== "SUPER_ADMIN" && (row as any).shopId) {
      const sh = (row as any).shop;
      if (!sh || (sh as any).deletedAt || !(sh as any).isActive) {
        return c.json({ error: "Shop disabled", code: "SHOP_DISABLED" }, 403);
      }
    }
    (c as any).set("user", payload);
    // SUPER_ADMIN shop impersonation via x-shop-id header (previously only in
    // unenforced enforceShopScope). Merged here so it works on every route
    // without per-router mounting.
    let shopId: string | null = payload.shopId ?? null;
    if (payload.role === "SUPER_ADMIN") {
      const headerShop = c.req.header("x-shop-id") || c.req.header("X-Shop-Id");
      if (headerShop) shopId = headerShop;
    }
    (c as any).set("shopId", shopId);
    (c as any).set("userId", payload.userId);
    (c as any).set("role", payload.role);
    await next();
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Invalid token";
    if (msg.includes("expired")) return c.json({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401);
    return c.json({ error: "Unauthorized — invalid token", code: "UNAUTHORIZED" }, 401);
  }
}

export function requireRole(...roles: string[]) {
  return async (c: Context, next: Next) => {
    const role = (c as any).get("role") as string | undefined;
    const user = (c as any).get("user") as JwtPayload | undefined;
    if (!user || !role) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
    if (!roles.includes(role)) {
      return c.json({ error: `Forbidden — requires role: ${roles.join(",")}`, code: "FORBIDDEN" }, 403);
    }
    await next();
  };
}

// Read the permission fresh from the DB, never from the (stale) JWT, so an
// owner's grant/revoke takes effect immediately. Fails closed on DB errors.
async function staffCanManageInventory(c: Context): Promise<boolean> {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user || user.role !== "STAFF") return false;
  try {
    const row = await prisma.user.findUnique({
      where: { id: user.userId },
      select: { canManageInventory: true },
    });
    return row?.canManageInventory === true;
  } catch {
    return false;
  }
}

function forbidden(c: Context, message: string) {
  return c.json({ error: message, code: "FORBIDDEN" }, 403);
}

// Shop inventory writes: owner always, staff only with canManageInventory.
// SUPER_ADMIN is platform-only and must not write shop stock; use the master
// catalog helpers for platform data.
export async function requireInventoryWrite(c: Context, next: Next) {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (user.role === "SHOP_OWNER" || (user.role === "STAFF" && (await staffCanManageInventory(c)))) {
    await next();
    return;
  }
  return forbidden(c, "Forbidden — inventory access not granted by owner");
}

// Offline shop routes are for shop members and the platform admin. Online
// accounts are brand-level (no shop/counter) and use /api/online instead.
export async function requireOfflineRole(c: Context, next: Next) {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (isOnlineRole(user.role)) return forbidden(c, "Forbidden — online accounts use the online API");
  await next();
}

// Online admin surface: the online team, plus SUPER_ADMIN for read access.
export async function requireOnlineRole(c: Context, next: Next) {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (user.role !== "SUPER_ADMIN" && !isOnlineRole(user.role)) {
    return forbidden(c, "Forbidden — requires an online role");
  }
  await next();
}

// Brand online configuration/catalog/team writes: the online owner or the
// platform admin. Online staff stay read-only.
export async function requireOnlineOwner(c: Context, next: Next) {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (user.role !== "ONLINE_OWNER" && user.role !== "SUPER_ADMIN") {
    return forbidden(c, "Forbidden — requires role: ONLINE_OWNER");
  }
  await next();
}

// Read-only shop back-office data (batches/expiry): owners and the platform
// admin, who inspects one shop at a time via ?shopId.
export async function requireShopRead(c: Context, next: Next) {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (user.role !== "SHOP_OWNER" && user.role !== "SUPER_ADMIN") {
    return forbidden(c, "Forbidden — requires role: SHOP_OWNER");
  }
  await next();
}

// Shop configuration/management writes are owner-only; SUPER_ADMIN is denied
// for shop-scoped writes (it manages the platform, not a shop).
export async function requireShopManage(c: Context, next: Next) {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (user.role !== "SHOP_OWNER") return forbidden(c, "Forbidden — requires role: SHOP_OWNER");
  await next();
}

// Platform master catalog writes are SUPER_ADMIN-only; shop roles cannot write
// the shared catalog (they work through their shop-scoped products instead).
export async function requireMasterCatalogWrite(c: Context, next: Next) {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  if (user.role !== "SUPER_ADMIN") return forbidden(c, "Forbidden — requires role: SUPER_ADMIN");
  await next();
}

// Read access to the master catalog: platform admins, owners, staff whose
// owner granted inventory management, and the brand online team (read-only;
// they pick products for online listings).
export async function canBrowseMasterCatalog(c: Context): Promise<boolean> {
  const user = c.get("user") as JwtPayload | undefined;
  if (!user) return false;
  if (user.role === "SUPER_ADMIN" || user.role === "SHOP_OWNER" || isOnlineRole(user.role)) return true;
  return staffCanManageInventory(c);
}

// Allow SUPER_ADMIN to access any shop via x-shop-id header, otherwise enforce shopId from token
export async function enforceShopScope(c: Context, next: Next) {
  const user = (c as any).get("user") as JwtPayload | undefined;
  if (!user) return c.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, 401);
  // SUPER_ADMIN can impersonate shop via header x-shop-id
  if (user.role === "SUPER_ADMIN") {
    const headerShop = c.req.header("x-shop-id") || c.req.query("shopId");
    if (headerShop) (c as any).set("shopId", headerShop);
    // otherwise leave null -> means all shops (for shop listing)
  }
  await next();
}
