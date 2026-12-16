-- Additive only: legacy statuses and all existing message data are retained.
ALTER TYPE "DeliveryStatus" ADD VALUE 'UNCERTAIN';

ALTER TABLE "Message"
  ADD COLUMN "outboundAttemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "outboundClaimId" TEXT,
  ADD COLUMN "outboundClaimExpiresAt" TIMESTAMP(3),
  ADD COLUMN "outboundSubmitStartedAt" TIMESTAMP(3),
  ADD COLUMN "outboundNextAttemptAt" TIMESTAMP(3),
  ADD COLUMN "outboundFailureCode" TEXT,
  ADD COLUMN "outboundReceipt" JSONB;

CREATE INDEX "Message_outbound_due_idx"
  ON "Message"("deliveryStatus", "outboundNextAttemptAt", "id");
CREATE INDEX "Message_outbound_claim_idx"
  ON "Message"("deliveryStatus", "outboundClaimExpiresAt", "id");
