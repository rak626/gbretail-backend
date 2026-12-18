// Server-side cart resolution for the brand storefront.
// Every line resolves to one OnlineListing (the online price) plus the
// fulfilment shop's ShopProduct (the shared physical stock). Online and
// offline prices never mix: ShopProduct.shopPrice is never read here.
import type { MasterProduct, OnlineListing, ShopProduct } from "@prisma/client";
import { prisma } from "./prisma.js";
import { round2, dec, MAX_MONEY } from "./money.js";
import { AppError } from "./errors.js";

type ListingWithMaster = OnlineListing & { masterProduct: MasterProduct };

/** A validated cart line. `sp` owns the stock; `listing` owns the price. */
export type CheckoutLine = {
  listing: ListingWithMaster;
  sp: ShopProduct;
  qty: number;
  unitPrice: number;
  lineTotal: number;
};

export type ResolvedCart = { lines: CheckoutLine[]; gross: number };

function listingPrice(l: ListingWithMaster): number {
  const name = l.masterProduct.name;
  const price = l.masterProduct.is_loose ? l.ratePerKg : l.price;
  if (price == null) throw new AppError(409, `Online price missing: ${name}`, "PRICE_MISSING");
  const n = round2(dec(price));
  if (!Number.isFinite(n) || n < 0 || n > MAX_MONEY) throw new AppError(409, `Bad online price: ${name}`, "VALIDATION");
  return n;
}

/**
 * Validates every cart line and computes online prices server-side.
 * Accepted refs: listingId, masterProductId, or the legacy shopProductId
 * (mapped to its master product until the storefront migrates).
 */
export async function resolveCheckoutLines(items: unknown[], shopId: string): Promise<ResolvedCart> {
  const rows = Array.isArray(items) ? (items as Record<string, unknown>[]) : [];
  if (rows.length === 0 || rows.length > 50) throw new AppError(400, "items[1..50] required", "VALIDATION");
  for (const it of rows) {
    if (!it?.listingId && !it?.masterProductId && !it?.shopProductId) {
      throw new AppError(400, "Line requires listingId, masterProductId or shopProductId", "VALIDATION");
    }
  }

  const legacyIds = [...new Set(rows.map((it) => String(it?.shopProductId ?? "")).filter(Boolean))];
  const legacyRows = legacyIds.length
    ? await prisma.shopProduct.findMany({
        where: { id: { in: legacyIds }, shopId },
        select: { id: true, masterProductId: true, deletedAt: true },
      })
    : [];
  const legacyById = new Map(legacyRows.map((s) => [s.id, s]));

  const wantedMasterIds = new Set<string>();
  for (const it of rows) {
    if (it?.masterProductId) wantedMasterIds.add(String(it.masterProductId));
    if (it?.shopProductId) {
      const legacy = legacyById.get(String(it.shopProductId));
      if (!legacy || legacy.deletedAt) throw new AppError(409, "Product not available", "PRODUCT_UNAVAILABLE");
      wantedMasterIds.add(legacy.masterProductId);
    }
  }
  const listingIds = [...new Set(rows.map((it) => String(it?.listingId ?? "")).filter(Boolean))];

  const listings = await prisma.onlineListing.findMany({
    where: {
      OR: [
        ...(listingIds.length ? [{ id: { in: listingIds } }] : []),
        ...(wantedMasterIds.size ? [{ masterProductId: { in: [...wantedMasterIds] } }] : []),
      ],
    },
    include: { masterProduct: true },
  });
  const byListingId = new Map(listings.map((l) => [l.id, l]));
  const byMasterId = new Map(listings.map((l) => [l.masterProductId, l]));

  const resolved = rows.map((it) => {
    let listing: ListingWithMaster | undefined;
    if (it?.listingId) listing = byListingId.get(String(it.listingId));
    else if (it?.masterProductId) listing = byMasterId.get(String(it.masterProductId));
    else {
      const legacy = legacyById.get(String(it?.shopProductId ?? ""));
      listing = legacy ? byMasterId.get(legacy.masterProductId) : undefined;
    }
    if (!listing) throw new AppError(409, "Product is not in the online catalog", "NOT_ONLINE");
    if (!listing.isEnabled) throw new AppError(409, `Not available online: ${listing.masterProduct.name}`, "NOT_ONLINE");
    if (!listing.masterProduct.isActive || listing.masterProduct.deletedAt) {
      throw new AppError(409, `Product not active: ${listing.masterProduct.name}`, "NOT_ACTIVE");
    }
    const qty = Number(it?.qty ?? it?.quantity ?? it?.weight ?? 0);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 999) throw new AppError(400, "Invalid qty for item", "VALIDATION");
    return { listing, qty };
  });

  const seen = new Set<string>();
  for (const r of resolved) {
    if (seen.has(r.listing.id)) throw new AppError(400, "Duplicate product in items", "VALIDATION");
    seen.add(r.listing.id);
  }

  const masterIds = [...new Set(resolved.map((r) => r.listing.masterProductId))];
  const stockRows = await prisma.shopProduct.findMany({
    where: { shopId, masterProductId: { in: masterIds }, deletedAt: null },
  });
  const stockByMaster = new Map(stockRows.map((s) => [s.masterProductId, s]));

  const lines: CheckoutLine[] = [];
  let gross = 0;
  for (const r of resolved) {
    const sp = stockByMaster.get(r.listing.masterProductId);
    if (!sp) {
      throw new AppError(409, `Not stocked at the fulfilment shop: ${r.listing.masterProduct.name}`, "NOT_STOCKED");
    }
    const unitPrice = listingPrice(r.listing);
    const lineTotal = round2(unitPrice * r.qty);
    gross = round2(gross + lineTotal);
    lines.push({ listing: r.listing, sp, qty: r.qty, unitPrice, lineTotal });
  }
  return { lines, gross };
}
