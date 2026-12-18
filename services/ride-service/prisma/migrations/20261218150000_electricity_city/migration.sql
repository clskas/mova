-- Ville du compteur (Beni, Butembo…) : routage des commandes vers les agents de la ville.
ALTER TABLE "electricity_orders" ADD COLUMN IF NOT EXISTS "city" TEXT;
CREATE INDEX IF NOT EXISTS "electricity_orders_city_status_idx" ON "electricity_orders" ("city", "status");
