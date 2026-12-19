-- Preuve que le client a son code : heure du SMS accepté, nombre d'envois, code vu dans l'app.
-- (1re version : mauvais nom de table, migration en échec ; listée dans prisma/rolled-back-migrations.txt.)
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "codeSmsAt" TIMESTAMP(3);
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "codeSmsCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "codeViewedAt" TIMESTAMP(3);
