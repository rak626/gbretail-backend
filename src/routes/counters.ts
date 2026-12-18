import { Hono } from "hono";
import { prisma } from "../lib/prisma.js";
import { requireAuth, requireOfflineRole, requireRole } from "../middleware/auth.js";

const counters = new Hono();

counters.use("*", requireAuth as any);
counters.use("*", requireOfflineRole as any);

// GET /api/counters?shopId=  — list counters for shop (shopId from token unless SUPER_ADMIN)
counters.get("/", async (c) => {
  const user = (c as any).get("user" as any) as any;
  const queryShopId = c.req.query("shopId");
  let shopId: string | null = null;

  if (user.role === "SUPER_ADMIN") {
    shopId = queryShopId || null;
    if (!shopId) {
      // return all counters grouped? For super admin without shopId, return all
      const all = await prisma.counter.findMany({ where: { deletedAt: null }, include: { shop: { select: { id: true, name: true } } }, orderBy: { createdAt: "desc" } });
      return c.json({ counters: all });
    }
  } else {
    shopId = user.shopId;
  }

  if (!shopId) return c.json({ error: "Shop not found", code: "NOT_FOUND" }, 400);
  const items = await prisma.counter.findMany({ where: { shopId, deletedAt: null }, orderBy: { createdAt: "asc" } });
  return c.json({ counters: items });
});

// POST /api/counters {name?, shopId?}
// Empty/blank name → auto-generate the first missing generic number:
// existing {Counter 1, Counter 3} yields "Counter 2". Explicit names kept
// for API compat; shop-level uniqueness is the race guard.
counters.post("/", requireRole("SUPER_ADMIN", "SHOP_OWNER") as any, async (c) => {
  const user = (c as any).get("user" as any) as any;
  try {
    const body = await c.req.json();
    let shopId = body.shopId ? String(body.shopId) : null;
    let name = String(body.name ?? "").trim();

    if (user.role === "SHOP_OWNER" || user.role === "STAFF") {
      shopId = user.shopId;
    } else if (user.role === "SUPER_ADMIN" && !shopId) {
      return c.json({ error: "shopId required for SUPER_ADMIN", code: "SHOP_REQUIRED" }, 400);
    }

    if (!shopId) return c.json({ error: "shopId required", code: "SHOP_REQUIRED" }, 400);

    const shop = await prisma.shop.findUnique({ where: { id: shopId } });
    if (!shop || (shop as any).deletedAt || !(shop as any).isActive) return c.json({ error: "Shop not found or inactive", code: "NOT_FOUND" }, 404);

    if (!name) {
      const siblings = await prisma.counter.findMany({ where: { shopId, deletedAt: null }, select: { name: true } });
      const taken = new Set<number>();
      for (const s of siblings) {
        const m = /^\s*counter\s+(\d+)\s*$/i.exec(s.name ?? "");
        if (m) taken.add(parseInt(m[1], 10));
      }
      let n = 1;
      while (taken.has(n)) n += 1;
      name = `Counter ${n}`;
    }
    if (name.length > 50) return c.json({ error: "Name too long", code: "VALIDATION" }, 400);

    const activeDup = await prisma.counter.findFirst({ where: { shopId, name, deletedAt: null } });
    if (activeDup) return c.json({ error: "Counter name already exists in this shop", code: "CONFLICT" }, 409);

    // A soft-deleted counter holds the unique name — re-adding it restores
    // instead of crashing on the unique constraint. This is also what makes
    // auto gap-fill work: deleting Counter 2 then adding recreates Counter 2.
    const softDeleted = await prisma.counter.findFirst({ where: { shopId, name, deletedAt: { not: null } } });
    if (softDeleted) {
      const restored = await prisma.counter.update({ where: { id: softDeleted.id }, data: { deletedAt: null, isActive: true } });
      return c.json({ counter: restored, restored: true }, 200);
    }

    const counter = await prisma.counter.create({ data: { shopId, name } });
    return c.json({ counter }, 201);
  } catch (e) {
    const { toAppError: toAppErr2 } = await import("../lib/errors.js");
    const appErr = toAppErr2(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 401 | 403 | 404 | 409 | 500 | 503);
  }
});

// PATCH /api/counters/:id
counters.patch("/:id", requireRole("SUPER_ADMIN", "SHOP_OWNER") as any, async (c) => {
  const user = (c as any).get("user" as any) as any;
  const id = c.req.param("id");
  try {
    const counter = await prisma.counter.findUnique({ where: { id } });
    if (!counter || (counter as any).deletedAt) return c.json({ error: "Counter not found", code: "NOT_FOUND" }, 404);
    if (user.role !== "SUPER_ADMIN" && (counter as any).shopId !== user.shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);

    const body = await c.req.json();
    const data: Record<string, unknown> = {};
    if (body.name !== undefined) {
      const n = String(body.name).trim();
      if (!n) return c.json({ error: "Name required", code: "VALIDATION" }, 400);
      // uniqueness check
      const dup = await prisma.counter.findFirst({ where: { shopId: (counter as any).shopId, name: n, deletedAt: null, id: { not: id } } as any });
      if (dup) return c.json({ error: "Counter name already exists", code: "CONFLICT" }, 409);
      data.name = n;
    }
    if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);
    if (Object.keys(data).length === 0) return c.json({ error: "No valid fields", code: "VALIDATION" }, 400);

    const updated = await prisma.counter.update({ where: { id }, data });
    return c.json({ counter: updated });
  } catch (e) {
    const { toAppError: toAppErr2 } = await import("../lib/errors.js");
    const appErr = toAppErr2(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 401 | 403 | 404 | 409 | 500 | 503);
  }
});

// DELETE /api/counters/:id — soft delete + auto-unassign attached staff
// (their counterId is cleared; they fall back to the emptiest counter at
// next login and show as Auto on the Users page).
// Atomic: staff unassign + counter soft-delete in one tx.
counters.delete("/:id", requireRole("SUPER_ADMIN", "SHOP_OWNER") as any, async (c) => {
  const user = (c as any).get("user" as any) as any;
  const id = c.req.param("id");
  try {
    const counter = await prisma.counter.findUnique({ where: { id } });
    if (!counter || (counter as any).deletedAt) return c.json({ error: "Not found or already deleted", code: "NOT_FOUND" }, 404);
    if (user.role !== "SUPER_ADMIN" && (counter as any).shopId !== user.shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    const { unassignCount, updated } = await prisma.$transaction(async (tx) => {
      const unassign = await tx.user.updateMany({ where: { counterId: id, deletedAt: null }, data: { counterId: null } });
      const upd = await tx.counter.updateMany({ where: { id, deletedAt: null }, data: { deletedAt: new Date(), isActive: false } });
      if (upd.count === 0) throw Object.assign(new Error("Not found or already deleted"), { status: 404 });
      const fresh = await tx.counter.findUnique({ where: { id } });
      return { unassignCount: unassign.count, updated: fresh };
    });
    return c.json({ counter: updated, softDeleted: true, unassignedStaff: unassignCount });
  } catch (e) {
    const { toAppError: toAppErr2 } = await import("../lib/errors.js");
    const appErr = toAppErr2(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 401 | 403 | 404 | 409 | 500 | 503);
  }
});

// POST /api/counters/:id/restore
counters.post("/:id/restore", requireRole("SUPER_ADMIN", "SHOP_OWNER") as any, async (c) => {
  const user = (c as any).get("user" as any) as any;
  const id = c.req.param("id");
  try {
    const counter = await prisma.counter.findUnique({ where: { id } });
    if (!counter) return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
    if (!(counter as any).deletedAt) return c.json({ counter, message: "Already active" });
    if (user.role !== "SUPER_ADMIN" && (counter as any).shopId !== user.shopId) return c.json({ error: "Forbidden", code: "FORBIDDEN" }, 403);
    const updated = await prisma.counter.update({ where: { id }, data: { deletedAt: null, isActive: true } });
    return c.json({ counter: updated });
  } catch (e) {
    const { toAppError: toAppErr2 } = await import("../lib/errors.js");
    const appErr = toAppErr2(e);
    return c.json({ error: appErr.message, code: appErr.code }, appErr.status as 400 | 401 | 403 | 404 | 409 | 500 | 503);
  }
});

export default counters;
