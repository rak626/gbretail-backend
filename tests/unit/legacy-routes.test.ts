import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import app from "../../src/app.js";

describe("legacy routes", () => {
  it("exposes the Hono app without starting a server", () => {
    expect(typeof app.fetch).toBe("function");
  });

  it("no longer mounts the legacy product or transfer routes", async () => {
    for (const prefix of ["/api/products", "/api/transfers"]) {
      const res = await app.request(prefix);
      expect(res.status, prefix).toBe(404);
      expect(((await res.json()) as { code?: string }).code).toBe("NOT_FOUND");
    }
  });

  it("no longer ships the legacy route modules", async () => {
    for (const name of ["products", "transfers"]) {
      expect(existsSync(new URL(`../../src/routes/${name}.ts`, import.meta.url)), name).toBe(false);
      const spec = `../../src/routes/${name}.js`;
      await expect(import(spec), name).rejects.toThrow();
    }
  });
});
