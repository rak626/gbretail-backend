-- Record the FEFO batch split per order line so a cancellation can restore
-- every consumed batch exactly. Legacy rows stay NULL and fall back to
-- shopProductBatchId.
ALTER TABLE "OrderItem" ADD COLUMN "batchAllocations" JSONB;
