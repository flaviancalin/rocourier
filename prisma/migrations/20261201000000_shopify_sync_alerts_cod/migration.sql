-- Shopify delivery sync + fulfil on pickup, merchant alerts, restock choice, AWB COD defaults
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "syncFulfillmentStatus" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "fulfillOnPickup" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "fulfillOnPickupNotify" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "alertEmail" TEXT;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "alertOnRefused" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "alertOnFailedDelivery" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "alertOnAutomationError" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "onReturnedRestock" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "codIncludeShipping" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "codRound" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ShopSettings" ADD COLUMN IF NOT EXISTS "defaultShipmentPayer" TEXT NOT NULL DEFAULT 'recipient';
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "shippingCharged" DOUBLE PRECISION;
