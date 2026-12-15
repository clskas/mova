-- Avances SENGA chez les partenaires (argent déposé pour acheter les produits des commandes).
DO $$ BEGIN
  CREATE TYPE "PartnerAdvanceEntryKind" AS ENUM ('DEPOSIT', 'PURCHASE', 'ADJUSTMENT', 'WITHDRAWAL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "partner_advances" (
  "restaurantId" TEXT NOT NULL,
  "restaurantName" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "balanceCdf" INTEGER NOT NULL DEFAULT 0,
  "lowThresholdCdf" INTEGER NOT NULL DEFAULT 50000,
  "negativeLimitCdf" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "partner_advances_pkey" PRIMARY KEY ("restaurantId")
);

CREATE TABLE IF NOT EXISTS "partner_advance_entries" (
  "id" TEXT NOT NULL,
  "restaurantId" TEXT NOT NULL,
  "kind" "PartnerAdvanceEntryKind" NOT NULL,
  "amountCdf" INTEGER NOT NULL,
  "balanceAfterCdf" INTEGER NOT NULL,
  "reference" TEXT NOT NULL,
  "deliveryId" TEXT,
  "method" TEXT,
  "note" TEXT,
  "receiptUrl" TEXT,
  "createdByUserId" TEXT,
  "createdByName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "partner_advance_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "partner_advance_entries_reference_key" ON "partner_advance_entries"("reference");
CREATE INDEX IF NOT EXISTS "partner_advance_entries_restaurantId_createdAt_idx" ON "partner_advance_entries"("restaurantId", "createdAt");
CREATE INDEX IF NOT EXISTS "partner_advance_entries_deliveryId_idx" ON "partner_advance_entries"("deliveryId");

DO $$ BEGIN
  ALTER TABLE "partner_advance_entries" ADD CONSTRAINT "partner_advance_entries_restaurantId_fkey"
    FOREIGN KEY ("restaurantId") REFERENCES "partner_advances"("restaurantId") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
