-- Apps that ring by themselves on a voice call push (older versions keep the chat push)
ALTER TABLE "push_devices" ADD COLUMN IF NOT EXISTS "callRing" BOOLEAN NOT NULL DEFAULT false;
