-- Shops and rental partners may set their own dollar rate (FC for 1 $).
-- NULL = they follow the SENGA rate, so nothing changes for existing partners.
ALTER TABLE "restaurants" ADD COLUMN IF NOT EXISTS "usdToCdfRate" DOUBLE PRECISION;
ALTER TABLE "rental_partner_profiles" ADD COLUMN IF NOT EXISTS "usdToCdfRate" DOUBLE PRECISION;
