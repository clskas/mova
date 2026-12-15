-- Courant prépayé Enka : commandes payées par le client, achetées au guichet par un agent SENGA.
DO $$ BEGIN
  CREATE TYPE "ElectricityOrderStatus" AS ENUM (
    'AWAITING_PAYMENT', 'PAID', 'IN_PROGRESS', 'COMPLETED', 'REFUND_PENDING', 'REFUNDED', 'CANCELLED'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "electricity_orders" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'ENKA',
  "status" "ElectricityOrderStatus" NOT NULL DEFAULT 'AWAITING_PAYMENT',
  "meterNumber" TEXT NOT NULL,
  "holderName" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "amountCdf" INTEGER NOT NULL,
  "feeCdf" INTEGER NOT NULL,
  "totalCdf" INTEGER NOT NULL,
  "outsideHours" BOOLEAN NOT NULL DEFAULT false,
  "agentUserId" TEXT,
  "agentName" TEXT,
  "takenAt" TIMESTAMP(3),
  "rechargeCode" TEXT,
  "receiptPhotoUrl" TEXT,
  "agentShareCdf" INTEGER,
  "failureReason" TEXT,
  "paidAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "refundedAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "electricity_orders_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "electricity_orders_userId_idx" ON "electricity_orders"("userId");
CREATE INDEX IF NOT EXISTS "electricity_orders_status_idx" ON "electricity_orders"("status");
CREATE INDEX IF NOT EXISTS "electricity_orders_agentUserId_idx" ON "electricity_orders"("agentUserId");
