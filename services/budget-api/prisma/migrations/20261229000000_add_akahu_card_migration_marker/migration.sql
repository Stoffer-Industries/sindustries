-- AlterTable
ALTER TABLE "budget_api"."LinkedCard"
ADD COLUMN "providerCardMigratedAt" TIMESTAMP(3),
ADD COLUMN "providerCardMigratedFrom" TEXT;
