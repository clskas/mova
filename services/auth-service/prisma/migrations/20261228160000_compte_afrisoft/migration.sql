-- Compte AfriSoft : lien entre un compte central (sub) et un compte SENGA, par application.
CREATE TABLE IF NOT EXISTS "afrisoft_accounts" (
    "sub" TEXT NOT NULL,
    "app" TEXT NOT NULL,
    "userId" TEXT,
    "refreshToken" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "checkStartedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "afrisoft_accounts_pkey" PRIMARY KEY ("sub", "app"),
    CONSTRAINT "afrisoft_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "afrisoft_accounts_userId_idx" ON "afrisoft_accounts"("userId");
