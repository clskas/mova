-- Hub amounts keep cents for USD (CDF stays whole francs). Lossless: every INTEGER fits DECIMAL(14,2).
ALTER TABLE "hub_payments" ALTER COLUMN "amountCdf" SET DATA TYPE DECIMAL(14,2);
