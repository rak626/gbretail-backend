import { Prisma } from "@prisma/client";
import { dec } from "./money.js";

export type StockChange = {
  shopId: string;
  shopProductId: string;
  before: number | Prisma.Decimal;
  after: number | Prisma.Decimal;
  threshold: number | Prisma.Decimal;
};

/** Mark every open alert for a shop product as resolved. Caller owns the transaction. */
export async function resolveOpenAlerts(
  tx: Prisma.TransactionClient,
  shopId: string,
  shopProductId: string,
): Promise<void> {
  await tx.stockAlert.updateMany({
    where: { shopId, shopProductId, resolvedAt: null },
    data: { resolvedAt: new Date() },
  });
}

/**
 * Record one low-stock event per crossing of the threshold. Stock and threshold
 * values are normalised with dec() so number and Decimal inputs behave alike.
 * All reads and writes run on the caller's transaction.
 */
export async function recordStockTransition(tx: Prisma.TransactionClient, change: StockChange): Promise<void> {
  const before = dec(change.before);
  const after = dec(change.after);
  const threshold = dec(change.threshold);

  if (before <= threshold && after > threshold) {
    await resolveOpenAlerts(tx, change.shopId, change.shopProductId);
    return;
  }

  if (!(before > threshold && after <= threshold)) return;

  const open = await tx.stockAlert.findFirst({
    where: { shopId: change.shopId, shopProductId: change.shopProductId, resolvedAt: null },
    select: { id: true },
  });
  if (open) return;

  const shopProduct = await tx.shopProduct.findUniqueOrThrow({
    where: { id: change.shopProductId },
    include: { masterProduct: true },
  });

  await tx.stockAlert.create({
    data: {
      shopId: change.shopId,
      shopProductId: change.shopProductId,
      nameSnapshot: shopProduct.masterProduct.name,
      unit: shopProduct.masterProduct.unit,
      stockQuantity: change.after,
      threshold: change.threshold,
    },
  });
}
