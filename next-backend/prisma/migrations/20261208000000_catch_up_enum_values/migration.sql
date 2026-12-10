-- Catch-up: status values the schema uses but no migration ever added
-- (production got them through `prisma db push`). Values are only added,
-- never removed: older values (e.g. PaymentStatus UNPAID) stay on databases
-- built from migrations, which is harmless.
--
-- Kept apart from the schema catch-up because Postgres does not allow a newly
-- added enum value to be used (e.g. as a column default) in the same
-- transaction.

ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'PLACED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'ACCEPTED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'DISPATCHED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'DELIVERED_VERIFIED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'COMPLETED';
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'DISPUTED';

ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'PENDING';
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'FAILED';

ALTER TYPE "PayoutBatchStatus" ADD VALUE IF NOT EXISTS 'DRAFT';
ALTER TYPE "PayoutBatchStatus" ADD VALUE IF NOT EXISTS 'APPROVED';

ALTER TYPE "PayoutStatus" ADD VALUE IF NOT EXISTS 'DRAFT';
ALTER TYPE "PayoutStatus" ADD VALUE IF NOT EXISTS 'APPROVED';
ALTER TYPE "PayoutStatus" ADD VALUE IF NOT EXISTS 'REVERSED';
