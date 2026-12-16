// Server-side cart resolution for POST /api/store/orders.
// Every line must resolve to a ShopProduct in the storefront's catalog. Legacy
// Product ids were retired with the /api/products route; the caller rejects
// legacy-only lines before this resolver runs. Validation messages/codes and
// price precedence mirror gbretail-catalog's OnlineStoreService (shopProductLine)
// so monolith and microservice stay behaviourally equal.
import type { MasterProduct, ShopProduct } from "@prisma/client";
import { prisma } from "./prisma.js";
import { round2, dec, MAX_MONEY } from "./money.js";
import { AppError } from "./errors.js";

type LineBase = { ref: string; qty: number; unitPrice: number; lineTotal: number };
type CatalogProduct = ShopProduct & { masterProduct: MasterProduct };

/** A validated cart line: `ref` is the ShopProduct row that owns the stock. */
export type CheckoutLine = LineBase & { kind: "shop"; sp: CatalogProduct; mp: MasterProduct };

export type ResolvedCart = { lines: CheckoutLine[]; gross: number };

/** ShopProduct price precedence: onlinePrice ?? shopPrice ?? master basePrice. */
function shopProductPrice(sp: ShopProduct, mp: MasterProduct): number {
  if (sp.onlinePrice != null) return round2(dec(sp.onlinePrice));
  if (sp.shopPrice != null) return round2(dec(sp.shopPrice));
  if (mp.basePrice != null) return round2(dec(mp.basePrice));
  return NaN;
}

function validPrice(unitPrice: number, name: string): number {
  if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > MAX_MONEY) {
    throw new AppError(409, `Bad price: ${name}`, "VALIDATION");
  }
  return unitPrice;
}

function shopLine(shopId: string, sp: CatalogProduct | undefined, qty: number): CheckoutLine {
  if (!sp || sp.deletedAt) throw new AppError(409, "Product not available", "PRODUCT_UNAVAILABLE");
  if (sp.shopId !== shopId) throw new AppError(403, "Product belongs to another shop", "FORBIDDEN");
  const mp = sp.masterProduct;
  const name = mp?.name ?? sp.id;
  if (!sp.isEnabled) throw new AppError(409, `Not enabled at this shop: ${name}`, "NOT_ENABLED");
  if (!sp.isOnline) throw new AppError(409, `Not available online: ${name}`, "NOT_ONLINE");
  if (!mp || !mp.isActive || mp.deletedAt) throw new AppError(409, `Product not active: ${name}`, "NOT_ACTIVE");
  const unitPrice = validPrice(shopProductPrice(sp, mp), name);
  return { kind: "shop", ref: sp.id, sp, mp, qty, unitPrice, lineTotal: round2(unitPrice * qty) };
}

/**
 * Validates every cart line and computes prices server-side.
 * Throws AppError (400/403/409) — the route's catch maps it to the envelope.
 */
export async function resolveCheckoutLines(items: any[], shopId: string): Promise<ResolvedCart> {
  const refs = items.map((it) => String(it?.shopProductId ?? ""));
  if (refs.some((r) => !r) || new Set(refs).size !== items.length) {
    throw new AppError(400, "Duplicate productId in items", "VALIDATION");
  }
  const dbSp = await prisma.shopProduct.findMany({
    where: { id: { in: [...new Set(refs)] } },
    include: { masterProduct: true },
  });
  const spById = new Map<string, CatalogProduct>(dbSp.map((s) => [s.id, s]));

  const lines: CheckoutLine[] = [];
  let gross = 0;
  for (const it of items) {
    const qty = Number(it.qty ?? it.quantity ?? it.weight ?? 0);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 999) throw new AppError(400, "Invalid qty for item", "VALIDATION");
    const line = shopLine(shopId, spById.get(String(it.shopProductId)), qty);
    gross = round2(gross + line.lineTotal);
    lines.push(line);
  }
  return { lines, gross };
}
