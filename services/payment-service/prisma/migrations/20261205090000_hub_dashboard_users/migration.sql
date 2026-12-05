-- AfriSoft Pay dashboard accounts managed online (VPS hub). Render also applies this unused table.
CREATE TABLE "hub_dashboard_users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "salt" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'LECTEUR',
    "mustChangePassword" BOOLEAN NOT NULL DEFAULT true,
    "sessionVersion" INTEGER NOT NULL DEFAULT 0,
    "createdBy" TEXT NOT NULL,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hub_dashboard_users_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "hub_dashboard_users_email_key" ON "hub_dashboard_users"("email");
