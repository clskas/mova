-- Dual currency: a rental partner may set the daily rate in US dollars; dailyRateCdf
-- then follows the admin dollar rate (recomputed when the rate changes).
ALTER TABLE "rental_vehicles" ADD COLUMN IF NOT EXISTS "dailyRateUsd" DOUBLE PRECISION;
