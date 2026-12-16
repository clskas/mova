-- Avances partenaires : le partenaire confirme (ou conteste) chaque dépôt depuis son portail.
ALTER TABLE "partner_advance_entries" ADD COLUMN IF NOT EXISTS "partnerStatus" TEXT;
ALTER TABLE "partner_advance_entries" ADD COLUMN IF NOT EXISTS "partnerRespondedAt" TIMESTAMP(3);
ALTER TABLE "partner_advance_entries" ADD COLUMN IF NOT EXISTS "partnerResponseNote" TEXT;
UPDATE "partner_advance_entries" SET "partnerStatus" = 'PENDING' WHERE "kind" = 'DEPOSIT' AND "partnerStatus" IS NULL;
CREATE INDEX IF NOT EXISTS "partner_advance_entries_restaurantId_partnerStatus_idx"
  ON "partner_advance_entries"("restaurantId", "partnerStatus");
