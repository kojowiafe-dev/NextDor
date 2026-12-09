-- Catch-up: tables, columns and indexes the schema has but no migration ever
-- created (production got them through `prisma db push`): the escrow ledger,
-- disputes, hero banners, webhook de-duplication, notification logs, WhatsApp
-- opt-ins and payout approvals.
--
-- Every statement is a no-op when its object already exists, so this is safe
-- on production and builds the same schema on a new database.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "VendorFundsStatus" AS ENUM ('PENDING_FULFILLMENT', 'ESCROW', 'AVAILABLE', 'DISPUTED', 'IN_PAYOUT', 'PAID_OUT', 'REFUNDED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "LedgerAccountType" AS ENUM ('ASSET', 'LIABILITY', 'REVENUE', 'EXPENSE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "LedgerEntryType" AS ENUM ('PAYMENT_RECEIVED', 'ESCROW_START', 'ESCROW_CLEARED', 'GATEWAY_SETTLEMENT', 'PAYOUT_INITIATED', 'PAYOUT_CONFIRMED', 'PAYOUT_FEE', 'PAYOUT_FAILED_REVERSAL', 'PAYOUT_REVERSED', 'REFUND_FULL', 'REFUND_PARTIAL', 'DISPUTE_FREEZE', 'DISPUTE_RELEASE', 'ADJUSTMENT');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "DisputeReason" AS ENUM ('WRONG_PRODUCT', 'DAMAGED_PRODUCT', 'MISSING_ITEMS', 'ORDER_NEVER_ARRIVED', 'NOT_AS_DESCRIBED', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'RESOLVED', 'ESCALATED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "DisputeResolution" AS ENUM ('RELEASE_TO_VENDOR', 'PARTIAL_REFUND', 'FULL_REFUND');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "whatsappOptIn" BOOLEAN NOT NULL DEFAULT true,
ALTER COLUMN "status" SET DEFAULT 'PLACED',
ALTER COLUMN "paymentStatus" SET DEFAULT 'PENDING';

-- AlterTable
ALTER TABLE "payout_batches" ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "approvedBy" UUID,
ALTER COLUMN "status" SET DEFAULT 'DRAFT';

-- AlterTable
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "isBannerFeatured" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "whatsappOptIn" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "deliveryFeeAlloc" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "deliveryVerifiedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "escrowExpiresAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "escrowStartedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "flaggedForReview" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "fundsStatus" "VendorFundsStatus" NOT NULL DEFAULT 'PENDING_FULFILLMENT';

-- AlterTable
ALTER TABLE "vendor_payouts" ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "approvedBy" UUID,
ALTER COLUMN "status" SET DEFAULT 'DRAFT';

-- AlterTable
ALTER TABLE "vendors" ADD COLUMN IF NOT EXISTS "whatsappOptIn" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN IF NOT EXISTS "whatsappPhone" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "hero_banners" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "badge" TEXT NOT NULL DEFAULT 'Featured',
    "subtitle" TEXT NOT NULL,
    "bgImageUrl" TEXT NOT NULL,
    "ctaText" TEXT NOT NULL DEFAULT 'Shop Now',
    "ctaHref" TEXT NOT NULL DEFAULT '/shop',
    "secondaryText" TEXT DEFAULT 'View Deals',
    "secondaryHref" TEXT DEFAULT '/deals',
    "productId" UUID,
    "accentCards" JSONB,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hero_banners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ledger_accounts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "accountType" "LedgerAccountType" NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ledger_entries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "description" TEXT NOT NULL,
    "entryType" "LedgerEntryType" NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'GHS',
    "orderId" UUID,
    "vendorOrderId" UUID,
    "paymentId" UUID,
    "payoutId" UUID,
    "disputeId" UUID,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "ledger_lines" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "entryId" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "amountPesewas" INTEGER NOT NULL,
    "isDebit" BOOLEAN NOT NULL,
    "memo" TEXT,
    "vendorId" UUID,

    CONSTRAINT "ledger_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "disputes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "vendorOrderId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "customerId" UUID,
    "reason" "DisputeReason" NOT NULL,
    "details" TEXT,
    "evidenceUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "resolution" "DisputeResolution",
    "resolutionNote" TEXT,
    "frozenAmountPesewas" INTEGER NOT NULL,
    "refundAmountPesewas" INTEGER,
    "resolvedBy" UUID,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "processed_webhook_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "eventKey" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "rawPayload" JSONB,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "notification_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "channel" VARCHAR(20) NOT NULL,
    "event" VARCHAR(50) NOT NULL,
    "recipient" VARCHAR(255) NOT NULL,
    "status" VARCHAR(30) NOT NULL,
    "provider_msg_id" VARCHAR(255),
    "error" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "hero_banners_isActive_sortOrder_idx" ON "hero_banners"("isActive", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "ledger_accounts_code_key" ON "ledger_accounts"("code");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_entries_orderId_idx" ON "ledger_entries"("orderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_entries_vendorOrderId_idx" ON "ledger_entries"("vendorOrderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_entries_paymentId_idx" ON "ledger_entries"("paymentId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_entries_payoutId_idx" ON "ledger_entries"("payoutId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_entries_disputeId_idx" ON "ledger_entries"("disputeId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_entries_entryType_idx" ON "ledger_entries"("entryType");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_entries_createdAt_idx" ON "ledger_entries"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_lines_entryId_idx" ON "ledger_lines"("entryId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_lines_accountId_idx" ON "ledger_lines"("accountId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ledger_lines_vendorId_idx" ON "ledger_lines"("vendorId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "disputes_vendorOrderId_idx" ON "disputes"("vendorOrderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "disputes_orderId_idx" ON "disputes"("orderId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "disputes_vendorId_idx" ON "disputes"("vendorId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "disputes_status_idx" ON "disputes"("status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "processed_webhook_events_eventKey_key" ON "processed_webhook_events"("eventKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "processed_webhook_events_eventType_idx" ON "processed_webhook_events"("eventType");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "processed_webhook_events_processedAt_idx" ON "processed_webhook_events"("processedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "notification_logs_channel_event_idx" ON "notification_logs"("channel", "event");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "notification_logs_recipient_idx" ON "notification_logs"("recipient");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "notification_logs_created_at_idx" ON "notification_logs"("created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "products_isBannerFeatured_idx" ON "products"("isBannerFeatured");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "vendor_orders_fundsStatus_idx" ON "vendor_orders"("fundsStatus");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "vendor_orders_escrowExpiresAt_idx" ON "vendor_orders"("escrowExpiresAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "vendor_orders_flaggedForReview_idx" ON "vendor_orders"("flaggedForReview");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "hero_banners" ADD CONSTRAINT "hero_banners_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_vendorOrderId_fkey" FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "disputes" ADD CONSTRAINT "disputes_vendorOrderId_fkey" FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
