-- Access tokens carry the user's tokenVersion; bumping it invalidates every
-- access token issued before (password change/reset, Google account claim,
-- refresh-token replay). Existing tokens have no version and count as 0.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;
