CREATE TYPE "AiReplyGenerationStatus" AS ENUM (
  'PROCESSING', 'EFFECTS_STARTED', 'REPLY_CREATED', 'SKIPPED', 'EFFECTS_UNCERTAIN', 'FAILED'
);

ALTER TABLE "Message" ADD COLUMN "aiReplyToMessageId" TEXT;
CREATE UNIQUE INDEX "Message_aiReplyToMessageId_key" ON "Message"("aiReplyToMessageId");
ALTER TABLE "Message" ADD CONSTRAINT "Message_aiReplyToMessageId_fkey"
  FOREIGN KEY ("aiReplyToMessageId") REFERENCES "Message"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Message" ADD CONSTRAINT "Message_ai_reply_link_requires_ai"
  CHECK ("aiReplyToMessageId" IS NULL OR ("senderType" = 'AI' AND "aiReplyToMessageId" <> "id"));

CREATE TABLE "AiReplyGeneration" (
  "triggerMessageId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "conversationId" TEXT NOT NULL,
  "status" "AiReplyGenerationStatus" NOT NULL DEFAULT 'PROCESSING',
  "claimId" TEXT NOT NULL,
  "leaseExpiresAt" TIMESTAMP(3),
  "attemptCount" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "AiReplyGeneration_pkey" PRIMARY KEY ("triggerMessageId"),
  CONSTRAINT "AiReplyGeneration_triggerMessageId_fkey" FOREIGN KEY ("triggerMessageId")
    REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AiReplyGeneration_recovery_idx" ON "AiReplyGeneration"("status", "leaseExpiresAt", "triggerMessageId");
