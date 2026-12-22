-- AlterTable
ALTER TABLE "Shop" ADD COLUMN     "gstEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Shop" ADD COLUMN     "gstRate" DECIMAL(5,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "roundOff" DECIMAL(12,2) NOT NULL DEFAULT 0;
