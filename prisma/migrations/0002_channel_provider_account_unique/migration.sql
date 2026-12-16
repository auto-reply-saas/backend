-- DropIndex
DROP INDEX "Channel_type_provider_externalAccountId_key";

-- CreateIndex
CREATE UNIQUE INDEX "Channel_provider_externalAccountId_key" ON "Channel"("provider", "externalAccountId");
