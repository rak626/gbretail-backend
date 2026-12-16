import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Context, Next } from "hono";
import {
  requireInventoryWrite,
  requireShopManage,
  requireMasterCatalogWrite,
  canBrowseMasterCatalog,
} from "../../src/middleware/auth.js";

const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: { user: { findUnique } },
}));

type Role = "SUPER_ADMIN" | "SHOP_OWNER" | "STAFF";
type FakeUser = { userId: string; role: Role; shopId: string | null };
type Guard = (c: Context, next: Next) => Promise<unknown>;

function fakeCtx(user: FakeUser | undefined): Context {
  return {
    get: (key: string) => (key === "user" ? user : undefined),
    json: (body: unknown, status: number) => ({ body, status }),
  } as unknown as Context;
}

const owner: FakeUser = { userId: "u_owner", role: "SHOP_OWNER", shopId: "shop_a" };
const permittedStaff: FakeUser = { userId: "u_staff_ok", role: "STAFF", shopId: "shop_a" };
const unpermittedStaff: FakeUser = { userId: "u_staff_no", role: "STAFF", shopId: "shop_a" };
const superAdmin: FakeUser = { userId: "u_super", role: "SUPER_ADMIN", shopId: null };

function setFlag(value: boolean | null): void {
  findUnique.mockResolvedValue(value === null ? null : { canManageInventory: value });
}

async function allowed(guard: Guard, user: FakeUser): Promise<void> {
  const next = vi.fn(async () => undefined);
  const result = await guard(fakeCtx(user), next as unknown as Next);
  expect(result).toBeUndefined();
  expect(next).toHaveBeenCalledTimes(1);
}

async function forbidden(guard: Guard, user: FakeUser): Promise<void> {
  const next = vi.fn(async () => undefined);
  const result = await guard(fakeCtx(user), next as unknown as Next);
  expect(result).toMatchObject({ status: 403, body: { code: "FORBIDDEN" } });
  expect(next).not.toHaveBeenCalled();
}

describe("inventory RBAC helpers", () => {
  beforeEach(() => {
    findUnique.mockReset();
    setFlag(false);
  });

  it("SHOP_OWNER passes inventory write, shop manage and catalog browse without a DB flag lookup", async () => {
    await allowed(requireInventoryWrite, owner);
    await allowed(requireShopManage, owner);
    expect(await canBrowseMasterCatalog(fakeCtx(owner))).toBe(true);
    await forbidden(requireMasterCatalogWrite, owner);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("permitted STAFF passes inventory write and master catalog browse only", async () => {
    setFlag(true);
    await allowed(requireInventoryWrite, permittedStaff);
    expect(await canBrowseMasterCatalog(fakeCtx(permittedStaff))).toBe(true);
    await forbidden(requireShopManage, permittedStaff);
    await forbidden(requireMasterCatalogWrite, permittedStaff);
  });

  it("unpermitted STAFF is denied all writes and master catalog browse", async () => {
    setFlag(false);
    await forbidden(requireInventoryWrite, unpermittedStaff);
    await forbidden(requireShopManage, unpermittedStaff);
    await forbidden(requireMasterCatalogWrite, unpermittedStaff);
    expect(await canBrowseMasterCatalog(fakeCtx(unpermittedStaff))).toBe(false);
  });

  it("SUPER_ADMIN may write the master catalog but not shop inventory", async () => {
    await allowed(requireMasterCatalogWrite, superAdmin);
    await forbidden(requireInventoryWrite, superAdmin);
    await forbidden(requireShopManage, superAdmin);
    expect(await canBrowseMasterCatalog(fakeCtx(superAdmin))).toBe(true);
  });

  it("SHOP_OWNER may browse the master catalog", async () => {
    expect(await canBrowseMasterCatalog(fakeCtx(owner))).toBe(true);
  });

  it("reads canManageInventory fresh from the DB each time, never from the JWT", async () => {
    const staleTokenStaff = { ...permittedStaff, canManageInventory: false } as unknown as FakeUser;
    setFlag(true);
    expect(await canBrowseMasterCatalog(fakeCtx(staleTokenStaff))).toBe(true);
    setFlag(false);
    expect(await canBrowseMasterCatalog(fakeCtx(staleTokenStaff))).toBe(false);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: permittedStaff.userId },
      select: { canManageInventory: true },
    });
  });

  it("fails closed for STAFF when the DB lookup fails", async () => {
    findUnique.mockRejectedValue(new Error("db down"));
    await forbidden(requireInventoryWrite, unpermittedStaff);
    expect(await canBrowseMasterCatalog(fakeCtx(unpermittedStaff))).toBe(false);
  });

  it("denies guards when no user is present", async () => {
    const next = vi.fn(async () => undefined);
    for (const guard of [requireInventoryWrite, requireShopManage, requireMasterCatalogWrite]) {
      const result = await guard(fakeCtx(undefined), next as unknown as Next);
      expect(result).toMatchObject({ status: 401, body: { code: "UNAUTHORIZED" } });
    }
    expect(next).not.toHaveBeenCalled();
    expect(await canBrowseMasterCatalog(fakeCtx(undefined))).toBe(false);
  });
});
