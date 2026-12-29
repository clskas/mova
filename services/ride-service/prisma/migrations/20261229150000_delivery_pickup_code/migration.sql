-- Handover partner -> courier: the courier's app shows a code, the partner types it.
-- NULL = no code (older driver app, partner's own courier, parcels): same behaviour as before.
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "pickupCode" TEXT;
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "pickupAttemptCount" INTEGER NOT NULL DEFAULT 0;
-- PARTNER (code typed), COURIER (declared by the courier only), ADMIN.
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "pickupConfirmedBy" TEXT;
