-- Choix de la monnaie (FC ou $) : courses, services et recharges du portefeuille payés en
-- dollars par Mobile Money. amountCdf reste la référence ; le taux appliqué est gardé.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "currency" TEXT NOT NULL DEFAULT 'CDF';
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "amountUsdCents" INTEGER;
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "rateCdfPerUsd" DOUBLE PRECISION;
ALTER TABLE "service_payments" ADD COLUMN IF NOT EXISTS "rateCdfPerUsd" DOUBLE PRECISION;
ALTER TABLE "wallet_transactions" ADD COLUMN IF NOT EXISTS "currency" TEXT NOT NULL DEFAULT 'CDF';
ALTER TABLE "wallet_transactions" ADD COLUMN IF NOT EXISTS "amountUsdCents" INTEGER;
ALTER TABLE "wallet_transactions" ADD COLUMN IF NOT EXISTS "rateCdfPerUsd" DOUBLE PRECISION;
