import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { createApp } from "../../src/app.js";
import { requireRole } from "../../src/middleware/auth.js";

// Routes below return before touching Prisma, so these are DB-free unit tests.
const app = createApp();

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("error responses carry a stable code", () => {
  it("missing auth token → 401 UNAUTHORIZED", async () => {
    const res = await app.request("/api/shop-products");
    expect(res.status).toBe(401);
    expect(await body(res)).toMatchObject({ error: "Unauthorized — missing token", code: "UNAUTHORIZED" });
  });

  it("role check → 403 FORBIDDEN", async () => {
    const roles = new Hono();
    roles.use("*", async (c, next) => {
      (c as any).set("user", { userId: "u1" });
      (c as any).set("role", "STAFF");
      await next();
    });
    roles.get("/only-owner", requireRole("SHOP_OWNER"), (c) => c.json({ ok: true }));
    const res = await roles.request("/only-owner");
    expect(res.status).toBe(403);
    expect(await body(res)).toMatchObject({ error: "Forbidden — requires role: SHOP_OWNER", code: "FORBIDDEN" });
  });

  it("missing login fields → 400 VALIDATION", async () => {
    const res = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "x" }),
    });
    expect(res.status).toBe(400);
    expect(await body(res)).toMatchObject({ error: "Email and password required", code: "VALIDATION" });
  });

  it("missing refresh token → 401 UNAUTHORIZED", async () => {
    const res = await app.request("/api/auth/refresh", { method: "POST" });
    expect(res.status).toBe(401);
    expect(await body(res)).toMatchObject({ error: "Refresh token required", code: "UNAUTHORIZED" });
  });

  it("verify with no token → 401 UNAUTHORIZED", async () => {
    const res = await app.request("/api/auth/verify");
    expect(res.status).toBe(401);
    expect(await body(res)).toMatchObject({ error: "No token", code: "UNAUTHORIZED" });
  });

  it("unknown route → 404 NOT_FOUND", async () => {
    const res = await app.request("/api/does-not-exist");
    expect(res.status).toBe(404);
    expect(await body(res)).toMatchObject({ error: "Not Found", code: "NOT_FOUND" });
  });

  it("uncaught route error → 500 with an INTERNAL_ERROR code", async () => {
    const throwing = createApp();
    throwing.get("/__boom", () => {
      throw new Error("boom");
    });
    const res = await throwing.request("/__boom");
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ error: "boom", code: "INTERNAL_ERROR" });
  });
});
