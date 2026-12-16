-- Courant Enka : chat client ↔ agent SENGA sur une commande.
CREATE TABLE IF NOT EXISTS "electricity_chat_messages" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "senderRole" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "senderName" TEXT,
    "text" TEXT NOT NULL,
    "photoUrl" TEXT,
    "readByClientAt" TIMESTAMP(3),
    "readByAgentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "electricity_chat_messages_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "electricity_chat_messages_orderId_createdAt_idx" ON "electricity_chat_messages"("orderId", "createdAt");
CREATE INDEX IF NOT EXISTS "electricity_chat_messages_senderRole_readByAgentAt_idx" ON "electricity_chat_messages"("senderRole", "readByAgentAt");
