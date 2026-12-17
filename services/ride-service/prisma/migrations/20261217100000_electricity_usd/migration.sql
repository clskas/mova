-- Courant Enka en dollars : montants en centimes de $, taux figé, monnaie de paiement.
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "amountUsdCents" INTEGER;
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "feeUsdCents" INTEGER;
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "totalUsdCents" INTEGER;
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "rateCdfPerUsd" DOUBLE PRECISION;
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "payCurrency" TEXT NOT NULL DEFAULT 'CDF';
