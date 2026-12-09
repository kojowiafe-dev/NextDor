-- Track PROOF of email ownership separately from account activation.
--
-- "emailVerified" is also set when a signup code is confirmed over WhatsApp, which
-- proves the phone number, not the email. Google sign-in used it to decide whether
-- to link to an existing account, letting someone pre-register a victim's email
-- and keep access after the victim later signed in with Google.

-- AlterTable
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3);
-- Declared in schema.prisma but never created by a migration (schema drift).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "phoneVerifiedAt" TIMESTAMP(3);

ALTER TABLE "auth_codes" ADD COLUMN IF NOT EXISTS "channel" VARCHAR(20);

-- Backfill: a linked Google account has proven its email via Google.
-- Every other existing account is left unproven, because there is no record
-- of which channel verified it.
UPDATE "users" SET "emailVerifiedAt" = NOW()
WHERE "googleId" IS NOT NULL AND "emailVerifiedAt" IS NULL;
