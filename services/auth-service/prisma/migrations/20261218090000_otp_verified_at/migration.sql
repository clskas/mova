-- SMS code delivery monitoring: remember which codes were actually typed back.
ALTER TABLE "otp_codes" ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "otp_codes_createdAt_idx" ON "otp_codes"("createdAt");
