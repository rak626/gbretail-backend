// Shared stock engine: FEFO batch allocation, atomic decrement and exact
// restoration. Both the counter sale path and the online checkout use it so
// ShopProduct.stockQuantity and ShopProductBatch.quantity can never drift.
import { Prisma } from "@prisma/client";
import { AppError } from "./errors.js";
import { dec } from "./money.js";
import { recordStockTransition } from "./stockAlerts.js";

export type StockLine = { shopProductId: string; qty: number; name?: string };

export type BatchAllocation = { batchId: string; qty: number };

export type LineAllocation = {
  shopProductId: string;
  /** First batch touched (kept for OrderItem.shopProductBatchId compatibility). */
  batchId: string | null;
  allocations: BatchAllocation[];
};

/**
 * FEFO-allocate every line against the live batch pool. Lines sharing a
 * product consume the pool in order, so duplicate cart lines cannot
 * double-count the same batch quantity. Products with no batch rows are
 * allowed (stock-only products); products with batches must have enough.
 */
export async function allocateShopBatches(tx: Prisma.TransactionClient, lines: StockLine[]): Promise<LineAllocation[]> {
  const ids = [...new Set(lines.map((l) => l.shopProductId))];
  const batches = ids.length
    ? await tx.shopProductBatch.findMany({
        where: { shopProductId: { in: ids }, deletedAt: null, quantity: { gt: 0 } },
        orderBy: [{ expiryDate: "asc" }, { receivedAt: "asc" }],
        select: { id: true, shopProductId: true, quantity: true },
      })
    : [];

  const pool = new Map<string, Array<{ id: string; qty: number }>>();
  for (const b of batches) {
    const list = pool.get(b.shopProductId) ?? [];
    list.push({ id: b.id, qty: dec(b.quantity) });
    pool.set(b.shopProductId, list);
  }

  return lines.map((line) => {
    const available = pool.get(line.shopProductId) ?? [];
    if (available.length === 0) {
      return { shopProductId: line.shopProductId, batchId: null, allocations: [] };
    }
    let remaining = line.qty;
    const allocations: BatchAllocation[] = [];
    for (const batch of available) {
      if (remaining <= 1e-9) break;
      const take = Math.min(remaining, batch.qty);
      if (take > 0) {
        allocations.push({ batchId: batch.id, qty: take });
        batch.qty -= take;
        remaining -= take;
      }
    }
    if (remaining > 1e-9) {
      throw new AppError(409, `Insufficient batch stock for ${line.name ?? "item"}`, "INSUFFICIENT_STOCK");
    }
    return { shopProductId: line.shopProductId, batchId: allocations[0]?.batchId ?? null, allocations };
  });
}

export type StockDecrement = StockLine & { allocations: BatchAllocation[] };

/**
 * Decrement aggregate stock and every allocated batch atomically, then record
 * low-stock threshold crossings. Throws 409 instead of going negative.
 */
export async function decrementShopStock(
  tx: Prisma.TransactionClient,
  shopId: string,
  lines: StockDecrement[],
): Promise<void> {
  const batchTotals = new Map<string, number>();
  for (const line of lines) {
    for (const a of line.allocations) batchTotals.set(a.batchId, (batchTotals.get(a.batchId) ?? 0) + a.qty);
  }

  const touched: Array<{ shopProductId: string; before: number; after: number; threshold: number }> = [];
  for (const line of lines) {
    const sp = await tx.shopProduct.findUnique({
      where: { id: line.shopProductId },
      select: { stockQuantity: true, lowStockThreshold: true, deletedAt: true },
    });
    if (!sp || sp.deletedAt) {
      throw new AppError(409, `Product unavailable: ${line.name ?? line.shopProductId}`, "NOT_FOUND");
    }
    const before = dec(sp.stockQuantity);
    const res = await tx.shopProduct.updateMany({
      where: { id: line.shopProductId, stockQuantity: { gte: line.qty } },
      data: { stockQuantity: { decrement: line.qty } },
    });
    if (res.count === 0) {
      throw new AppError(409, `Insufficient stock for ${line.name ?? "item"}`, "INSUFFICIENT_STOCK");
    }
    touched.push({ shopProductId: line.shopProductId, before, after: before - line.qty, threshold: dec(sp.lowStockThreshold) });
  }

  for (const [batchId, qty] of batchTotals) {
    const res = await tx.shopProductBatch.updateMany({
      where: { id: batchId, quantity: { gte: qty } },
      data: { quantity: { decrement: qty } },
    });
    if (res.count === 0) {
      throw new AppError(409, "Batch stock changed during checkout", "INSUFFICIENT_STOCK");
    }
  }

  for (const t of touched) {
    await recordStockTransition(tx, {
      shopId,
      shopProductId: t.shopProductId,
      before: t.before,
      after: t.after,
      threshold: t.threshold,
    });
  }
}

export type RestorableItem = {
  shopProductId?: string | null;
  shopProductBatchId?: string | null;
  batchAllocations?: unknown;
  quantity?: unknown;
  weight?: unknown;
  isCustom?: boolean;
};

/**
 * Restore one order line. Uses the recorded FEFO split when present, otherwise
 * falls back to the legacy single batch id. Returns the shop product id.
 */
export async function restoreOrderItemStock(
  tx: Prisma.TransactionClient,
  item: RestorableItem,
): Promise<string | null> {
  if (item.isCustom || !item.shopProductId) return null;
  const qty = Number(item.quantity ?? item.weight ?? 0);
  if (!(qty > 0)) return null;
  const shopProductId = String(item.shopProductId);

  await tx.shopProduct.updateMany({ where: { id: shopProductId }, data: { stockQuantity: { increment: qty } } });

  const allocations = Array.isArray(item.batchAllocations) ? (item.batchAllocations as BatchAllocation[]) : null;
  if (allocations && allocations.length) {
    for (const a of allocations) {
      const batchQty = Number(a.qty);
      if (!a.batchId || !(batchQty > 0)) continue;
      await tx.shopProductBatch.updateMany({
        where: { id: String(a.batchId) },
        data: { quantity: { increment: batchQty } },
      });
    }
  } else if (item.shopProductBatchId) {
    await tx.shopProductBatch.updateMany({
      where: { id: String(item.shopProductBatchId) },
      data: { quantity: { increment: qty } },
    });
  }

  return shopProductId;
}
