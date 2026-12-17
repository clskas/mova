-- Paiement de service en dollars (Mobile Money USD, ex. courant Enka).
ALTER TABLE "service_payments" ADD COLUMN IF NOT EXISTS "currency" TEXT NOT NULL DEFAULT 'CDF';
ALTER TABLE "service_payments" ADD COLUMN IF NOT EXISTS "amountUsdCents" INTEGER;
