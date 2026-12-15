-- Recharge par SENGA : solde virtuel chez Enka (compte revendeur) et origine du code de chaque commande.
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "vendSource" TEXT;

DO $$ BEGIN
  CREATE TYPE "ElectricityVendorEntryKind" AS ENUM ('TOPUP', 'SALE', 'REVERSAL', 'ADJUSTMENT');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "electricity_vendor_accounts" (
  "provider" TEXT NOT NULL,
  "balanceCdf" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "electricity_vendor_accounts_pkey" PRIMARY KEY ("provider")
);

CREATE TABLE IF NOT EXISTS "electricity_vendor_entries" (
  "id" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "kind" "ElectricityVendorEntryKind" NOT NULL,
  "amountCdf" INTEGER NOT NULL,
  "balanceAfterCdf" INTEGER NOT NULL,
  "reference" TEXT NOT NULL,
  "orderId" TEXT,
  "note" TEXT,
  "receiptUrl" TEXT,
  "createdByUserId" TEXT,
  "createdByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "electricity_vendor_entries_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "electricity_vendor_entries_reference_key" ON "electricity_vendor_entries"("reference");
CREATE INDEX IF NOT EXISTS "electricity_vendor_entries_provider_createdAt_idx" ON "electricity_vendor_entries"("provider", "createdAt");
CREATE INDEX IF NOT EXISTS "electricity_vendor_entries_orderId_idx" ON "electricity_vendor_entries"("orderId");

DO $$ BEGIN
  ALTER TABLE "electricity_vendor_entries"
    ADD CONSTRAINT "electricity_vendor_entries_provider_fkey"
    FOREIGN KEY ("provider") REFERENCES "electricity_vendor_accounts"("provider") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
