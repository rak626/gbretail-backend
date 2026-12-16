import { Hono } from "hono";
import { type Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { dec } from "../lib/money.js";
import { getShopScope } from "../lib/shopScope.js";
import { requireAuth, requireRole, type AuthEnv } from "../middleware/auth.js";

const ALERT_LIMIT = 50;
const RESOLVED_VISIBLE_DAYS = 7;

// Mirrors the POS StockAlert type: numbers, ISO timestamps and a per-user `read`
// flag (never the raw model with Prisma Decimals or all users' acknowledgements).
type ApiStockAlert = {
  id: string;
  shopId: string;
  shopProductId: string;
  nameSnapshot: string;
  stockQuantity: number;
  threshold: number;
  unit: string;
  resolvedAt: string | null;
  createdAt: string;
  read: boolean;
};

const stockAlerts = new Hono<AuthEnv>();

stockAlerts.use("*", requireAuth);
// SUPER_ADMIN is platform-only: no bell, even with an x-shop-id header.
stockAlerts.use("*", requireRole("SHOP_OWNER", "STAFF"));

function visibleAlertsWhere(shopId: string, now: Date): Prisma.StockAlertWhereInput {
  const recent = new Date(now.getTime() - RESOLVED_VISIBLE_DAYS * 24 * 60 * 60 * 1000);
  return {
    shopId,
    OR: [{ resolvedAt: null }, { resolvedAt: { gte: recent } }],
  };
}

// GET /api/stock-alerts — newest 50 alerts for the caller's shop. Shop scope
// comes from the verified JWT; a query ?shopId is never trusted by getShopScope
// for owner/staff. Unread is per user and counts all visible unread alerts,
// not just the capped page.
stockAlerts.get("/", async (c) => {
  const { shopId } = getShopScope(c);
  if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);

  const userId = c.get("userId");
  const where = visibleAlertsWhere(shopId, new Date());
  const [rows, unread] = await Promise.all([
    prisma.stockAlert.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: ALERT_LIMIT,
      select: {
        id: true,
        shopId: true,
        shopProductId: true,
        nameSnapshot: true,
        stockQuantity: true,
        threshold: true,
        unit: true,
        resolvedAt: true,
        createdAt: true,
        acknowledgements: { where: { userId }, select: { alertId: true }, take: 1 },
      },
    }),
    prisma.stockAlert.count({
      where: { ...where, acknowledgements: { none: { userId } } },
    }),
  ]);

  const alerts: ApiStockAlert[] = rows.map((row) => ({
    id: row.id,
    shopId: row.shopId,
    shopProductId: row.shopProductId,
    nameSnapshot: row.nameSnapshot,
    stockQuantity: dec(row.stockQuantity),
    threshold: dec(row.threshold),
    unit: row.unit,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    read: row.acknowledgements.length > 0,
  }));

  return c.json({ alerts, unread });
});

// POST /api/stock-alerts/:id/read — per-user acknowledgement (idempotent upsert).
stockAlerts.post("/:id/read", async (c) => {
  const { shopId } = getShopScope(c);
  if (!shopId) return c.json({ error: "Shop not assigned", code: "NO_SHOP" }, 403);

  const id = c.req.param("id");
  const alert = await prisma.stockAlert.findUnique({ where: { id }, select: { shopId: true } });
  if (!alert) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
  if (alert.shopId !== shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

  const userId = c.get("userId");
  await prisma.stockAlertAcknowledgement.upsert({
    where: { alertId_userId: { alertId: id, userId } },
    update: { readAt: new Date() },
    create: { alertId: id, userId },
  });

  return c.json({ success: true });
});

export default stockAlerts;
