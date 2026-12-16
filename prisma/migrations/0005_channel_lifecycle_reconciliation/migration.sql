CREATE TYPE "ChannelLifecycleIntent" AS ENUM ('ACTIVATE', 'DEACTIVATE', 'DISCONNECT');
CREATE TYPE "ChannelLifecycleStatus" AS ENUM ('QUEUED', 'RUNNING', 'RETRY', 'SUCCEEDED', 'UNSUPPORTED', 'PARTIAL', 'FAILED');

ALTER TABLE "Channel" ADD COLUMN "disconnectedAt" TIMESTAMP(3);

CREATE TABLE "ChannelLifecycle" (
  "channelId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "operationId" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "desired" "ChannelLifecycleIntent" NOT NULL,
  "status" "ChannelLifecycleStatus" NOT NULL DEFAULT 'QUEUED',
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claimId" TEXT,
  "leaseExpiresAt" TIMESTAMP(3),
  "nextAttemptAt" TIMESTAMP(3),
  "verifyAfterAt" TIMESTAMP(3),
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ChannelLifecycle_pkey" PRIMARY KEY ("channelId"),
  CONSTRAINT "ChannelLifecycle_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ChannelLifecycle_operationId_key" ON "ChannelLifecycle"("operationId");
CREATE INDEX "ChannelLifecycle_due_idx" ON "ChannelLifecycle"("status", "nextAttemptAt", "channelId");
CREATE INDEX "ChannelLifecycle_lease_idx" ON "ChannelLifecycle"("status", "leaseExpiresAt", "channelId");
