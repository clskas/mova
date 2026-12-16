-- Courant Enka : savoir si le SMS du code de recharge est parti (sinon l'agent l'envoie par WhatsApp ou le renvoie).
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "codeSmsSent" BOOLEAN;
