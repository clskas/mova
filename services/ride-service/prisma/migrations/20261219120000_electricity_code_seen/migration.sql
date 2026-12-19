-- Preuve que le client a son code : heure du SMS accepté, nombre d'envois, code vu dans l'app.
ALTER TABLE "ElectricityOrder" ADD COLUMN "codeSmsAt" TIMESTAMP(3);
ALTER TABLE "ElectricityOrder" ADD COLUMN "codeSmsCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ElectricityOrder" ADD COLUMN "codeViewedAt" TIMESTAMP(3);
