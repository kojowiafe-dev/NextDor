/**
 * Auth Service — Core Domain Logic for Authentication.
 *
 * DESIGN PATTERN: Domain Service / Clean Architecture Use Case
 * ─────────────────────────────────────────────────────────────
 * Encapsulates password hashing (bcrypt), JWT access token issuance,
 * opaque refresh token rotation, email verification OTPs, and password recovery.
 *
 * KEY FIXES APPLIED:
 * ─────────────────────────────────────────────────────────────
 * Fix #1  — O(1) refresh token lookup via SHA-256 + bcrypt dual-hash strategy.
 * Fix #15 — verifyEmail throws BadRequestError on already-verified instead of
 *            silently issuing new tokens (was an account takeover vector).
 */

import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import { config } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import {
  UnauthorizedError,
  ConflictError,
  NotFoundError,
  BadRequestError,
} from "../../lib/errors.js";
import { UserRepository } from "./user.repository.js";
import { EmailService } from "../../lib/email.js";
import { dispatchEmailAsync } from "../../lib/email.queue.js";
import { WhatsAppService } from "../../lib/whatsapp.js";
import type { User } from "@prisma/client";

// ─── Types ────────────────────────────────────────────────────────────────────

export type AuthTokens = {
  accessToken: string;
  refreshToken: string;
};

export type AuthUser = Pick<User, "id" | "email" | "name" | "phone" | "role" | "vendorId">;

// ─── Token helpers ─────────────────────────────────────────────────────────────

function signAccessToken(userId: string, role: string, email?: string, vendorId?: string | null): string {
  return jwt.sign(
    { sub: userId, role, ...(email ? { email } : {}), ...(vendorId ? { vendorId } : {}) },
    config.JWT_SECRET,
    { algorithm: "HS256", expiresIn: config.JWT_ACCESS_EXPIRES_IN as jwt.SignOptions["expiresIn"] }
  );
}

function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

function generateOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

/**
 * FIX #1 — O(1) Token Lookup via SHA-256 Fingerprint.
 *
 * WHY TWO HASHES?
 * ─────────────────────────────────────────────────────────────
 * - `tokenHash` (bcrypt):   Slow, salted, tamper-proof — the security guard.
 *   Cannot be used as a DB lookup key because bcrypt includes a random salt,
 *   so the same raw token always produces a DIFFERENT hash each time.
 *
 * - `lookupHash` (SHA-256): Fast, deterministic — the search key.
 *   SHA-256(rawToken) always produces the SAME output for the same input,
 *   so we can store it as a @unique DB index and do a O(1) findUnique().
 *
 * HOW IT WORKS:
 *   On save:    hash(raw, bcrypt) → tokenHash; sha256(raw) → lookupHash
 *   On lookup:  sha256(incoming) → findUnique(lookupHash) → one bcrypt.compare
 *
 * BEFORE FIX (the bug):
 *   refresh() called findMany({ revokedAt: null }) → loaded ALL active tokens.
 *   Then looped and ran bcrypt.compare() on EACH. With 10,000 users = 10,000
 *   bcrypt calls × 100ms each = system halted. O(N) disaster.
 *
 * AFTER FIX:
 *   sha256(incoming) → findUnique(lookupHash) → O(1) indexed DB lookup.
 *   One single bcrypt.compare(). O(1) regardless of user count.
 */
function makeLookupHash(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

function verifyAccessToken(token: string): { sub: string; role: string; email?: string; vendorId?: string } {
  try {
    return jwt.verify(token, config.JWT_SECRET, { algorithms: ["HS256"] }) as { sub: string; role: string; email?: string; vendorId?: string };
  } catch {
    throw new UnauthorizedError("Invalid or expired access token");
  }
}

// ─── Auth Service Class ───────────────────────────────────────────────────────


export class AuthService {
  constructor(private readonly userRepo: UserRepository) {}

  /**
   * Static helper for token verification.
   */
  public static verifyAccessToken = verifyAccessToken;
  public static signAccessToken = signAccessToken;

  /**
   * Register a new customer account and dispatch a 6-digit verification code (Email or WhatsApp).
   */
  async register(input: {
    name: string;
    email: string;
    password: string;
    phone?: string;
    preferredOtpChannel?: "email" | "whatsapp";
    whatsappOptIn?: boolean;
  }): Promise<{ user: AuthUser; requiresVerification: boolean; email: string; otpChannel: "email" | "whatsapp" }> {
    const normalizedEmail = input.email.toLowerCase().trim();
    const existing = await this.userRepo.findByEmail(normalizedEmail);
    if (existing) {
      throw new ConflictError("An account with this email already exists");
    }

    const passwordHash = await bcrypt.hash(input.password, 12);

    let user: User;
    try {
      user = await this.userRepo.create({
        name: input.name.trim(),
        email: normalizedEmail,
        phone: input.phone,
        passwordHash,
        emailVerified: false,
        whatsappOptIn: input.whatsappOptIn ?? true,
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        throw new ConflictError("An account with this email already exists");
      }
      throw err;
    }

    // Generate 6-digit OTP code
    const code = generateOtp();
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    const otpChannel = input.preferredOtpChannel === "whatsapp" && input.phone ? "whatsapp" : "email";

    await this.userRepo.createAuthCode({
      email: normalizedEmail,
      codeHash,
      type: "VERIFY_EMAIL",
      expiresAt,
      channel: otpChannel,
    });

    if (otpChannel === "whatsapp" && input.phone) {
      await WhatsAppService.sendOtp(
        input.phone,
        code,
        "verification",
        { email: normalizedEmail, name: user.name }
      );
      logger.info({ userId: user.id, phone: input.phone }, "auth: verification code dispatched on register via WhatsApp");
    } else {
      // FIX #13: Send verification email asynchronously via queue (non-blocking)
      await dispatchEmailAsync({
        type: "verification",
        email: normalizedEmail,
        name: user.name,
        code,
      });
      logger.info({ userId: user.id, email: normalizedEmail }, "auth: verification code dispatched on register via email");
    }

    return {
      user: this._safeUser(user),
      requiresVerification: true,
      email: normalizedEmail,
      otpChannel,
    };
  }

  /**
   * Verifies the 6-digit OTP code, marks emailVerified = true, and issues login tokens.
   */
  async verifyEmail(input: {
    email: string;
    code: string;
  }): Promise<{ user: AuthUser; tokens: AuthTokens }> {
    const normalizedEmail = input.email.toLowerCase().trim();
    const user = await this.userRepo.findByEmail(normalizedEmail);
    if (!user) {
      throw new NotFoundError("Account not found");
    }

    // FIX #15: Don't silently issue tokens for already-verified accounts.
    // Original code issued new login tokens for ANY already-verified email
    // without checking the code at all — an attacker who knows a victim's email
    // could call this endpoint to get valid tokens for that user's account.
    // Correct behaviour: email already verified → direct them to login.
    if (user.emailVerified) {
      throw new BadRequestError("Email already verified. Please log in instead.");
    }

    const authCode = await this.userRepo.findLatestValidAuthCode(normalizedEmail, "VERIFY_EMAIL");
    if (!authCode) {
      throw new BadRequestError("Verification code has expired or is invalid. Please request a new code.");
    }

    if (authCode.attempts >= 5) {
      throw new BadRequestError("Too many incorrect attempts. Please request a new verification code.");
    }

    const isValid = await bcrypt.compare(input.code, authCode.code_hash);
    if (!isValid) {
      await this.userRepo.incrementAuthCodeAttempts(authCode.id);
      throw new BadRequestError("Invalid verification code. Please check and try again.");
    }

    // Mark code used and user as verified
    await this.userRepo.markAuthCodeUsed(authCode.id);
    // A WhatsApp-delivered code proves the phone, not the email (see markEmailVerified).
    const updatedUser = await this.userRepo.markEmailVerified(user.id, authCode.channel);

    // Dispatch welcome email asynchronously to newly verified shopper
    dispatchEmailAsync({
      type: "welcome_customer",
      email: normalizedEmail,
      customerName: updatedUser.name || "Valued Shopper",
    }).catch((err) => logger.warn({ err }, "auth: failed to queue welcome email"));

    const tokens = await this._issueTokens(updatedUser.id);
    logger.info({ userId: updatedUser.id, email: normalizedEmail }, "auth: email verified successfully");

    return { user: this._safeUser(updatedUser), tokens };
  }

  /**
   * Resends a 6-digit verification code with a 60-second cooldown rate limit (Email or WhatsApp).
   */
  async resendVerificationCode(
    email: string,
    preferredOtpChannel?: "email" | "whatsapp"
  ): Promise<{ success: boolean; message: string; channel: "email" | "whatsapp" }> {
    const normalizedEmail = email.toLowerCase().trim();
    const user = await this.userRepo.findByEmail(normalizedEmail);
    if (!user) {
      throw new NotFoundError("Account not found");
    }

    if (user.emailVerified) {
      throw new BadRequestError("This email address is already verified. You can log in.");
    }

    // Enforce 60-second cooldown
    const recent = await this.userRepo.findRecentAuthCode(normalizedEmail, "VERIFY_EMAIL", 60);
    if (recent) {
      throw new BadRequestError("Please wait at least 60 seconds before requesting a new verification code.");
    }

    const code = generateOtp();
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

    const channel = preferredOtpChannel === "whatsapp" && user.phone ? "whatsapp" : "email";

    await this.userRepo.createAuthCode({
      email: normalizedEmail,
      codeHash,
      type: "VERIFY_EMAIL",
      expiresAt,
      channel,
    });

    if (channel === "whatsapp" && user.phone) {
      await WhatsAppService.sendOtp(
        user.phone,
        code,
        "verification",
        { email: normalizedEmail, name: user.name }
      );
      logger.info({ email: normalizedEmail, phone: user.phone }, "auth: verification code resent via WhatsApp");
      return {
        success: true,
        message: "A new 6-digit verification code has been sent to your WhatsApp.",
        channel: "whatsapp",
      };
    } else {
      // FIX #13: Asynchronously dispatch verification email
      await dispatchEmailAsync({
        type: "verification",
        email: normalizedEmail,
        name: user.name,
        code,
      });
      logger.info({ email: normalizedEmail }, "auth: verification code resent via email");

      return {
        success: true,
        message: "A new 6-digit verification code has been sent to your email.",
        channel: "email",
      };
    }
  }

  /**
   * Sends a 6-digit password reset recovery code to the user's email or WhatsApp.
   */
  async forgotPassword(
    email: string,
    preferredOtpChannel?: "email" | "whatsapp"
  ): Promise<{ success: boolean; message: string; channel: "email" | "whatsapp" }> {
    const normalizedEmail = email.toLowerCase().trim();
    const user = await this.userRepo.findByEmail(normalizedEmail);

    let channel: "email" | "whatsapp" = "email";

    if (user && !user.deletedAt) {
      // 60-second cooldown
      const recent = await this.userRepo.findRecentAuthCode(normalizedEmail, "RESET_PASSWORD", 60);
      if (!recent) {
        const code = generateOtp();
        const codeHash = await bcrypt.hash(code, 10);
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins

        if (preferredOtpChannel === "whatsapp" && user.phone) channel = "whatsapp";

        await this.userRepo.createAuthCode({
          email: normalizedEmail,
          codeHash,
          type: "RESET_PASSWORD",
          expiresAt,
          channel,
        });

        if (channel === "whatsapp" && user.phone) {
          await WhatsAppService.sendOtp(
            user.phone,
            code,
            "password_reset",
            { email: normalizedEmail, name: user.name }
          );
          logger.info({ email: normalizedEmail, phone: user.phone }, "auth: password reset code dispatched via WhatsApp");
        } else {
          // FIX #13: Asynchronously dispatch password reset email
          await dispatchEmailAsync({
            type: "password_reset",
            email: normalizedEmail,
            name: user.name,
            code,
          });
          logger.info({ email: normalizedEmail }, "auth: password reset code dispatched via email");
        }
      }
    }

    // Always return generic success to prevent account enumeration
    return {
      success: true,
      message: channel === "whatsapp"
        ? "If an account exists, a password reset code has been sent to your WhatsApp."
        : "If an account exists with this email address, a password reset code has been sent to your email.",
      channel,
    };
  }

  /**
   * Validates reset code, updates password, and revokes all active session tokens.
   */
  async resetPassword(input: {
    email: string;
    code: string;
    password: string;
  }): Promise<{ success: boolean; message: string }> {
    const normalizedEmail = input.email.toLowerCase().trim();
    const user = await this.userRepo.findByEmail(normalizedEmail);
    if (!user || user.deletedAt) {
      throw new NotFoundError("Account not found");
    }

    const authCode = await this.userRepo.findLatestValidAuthCode(normalizedEmail, "RESET_PASSWORD");
    if (!authCode) {
      throw new BadRequestError("Reset code has expired or is invalid. Please request a new code.");
    }

    if (authCode.attempts >= 5) {
      throw new BadRequestError("Too many incorrect attempts. Please request a new reset code.");
    }

    const isValid = await bcrypt.compare(input.code, authCode.code_hash);
    if (!isValid) {
      await this.userRepo.incrementAuthCodeAttempts(authCode.id);
      throw new BadRequestError("Invalid reset code. Please check and try again.");
    }

    // Update password
    const passwordHash = await bcrypt.hash(input.password, 12);
    await this.userRepo.updatePassword(user.id, passwordHash);

    // A reset code delivered by email proves the user owns the address.
    if (authCode.channel === "email" && !user.emailVerifiedAt) {
      // First proof of ownership (same rule as the Google pre-hijack guard): a phone
      // number added without it may be an attacker's, and WhatsApp password resets
      // go to that number. Discard it along with any other outstanding codes.
      await this.userRepo.update(user.id, {
        emailVerified: true,
        emailVerifiedAt: new Date(),
        phone: null,
        phoneVerifiedAt: null,
      });
      await this.userRepo.invalidateAuthCodes(normalizedEmail);
    } else if (authCode.channel === "email") {
      await this.userRepo.markEmailOwnershipProven(user.id);
    }

    // Mark code used & revoke all sessions
    await this.userRepo.markAuthCodeUsed(authCode.id);
    await this.userRepo.revokeAllUserTokens(user.id);

    logger.info({ userId: user.id, email: normalizedEmail }, "auth: password reset successfully");

    return {
      success: true,
      message: "Your password has been reset successfully. Please sign in with your new password.",
    };
  }

  /**
   * Changes the authenticated user's password after verifying their current password,
   * then revokes all active refresh tokens.
   */
  async changePassword(
    userId: string,
    input: { currentPassword: string; newPassword: string }
  ): Promise<{ success: boolean; message: string }> {
    const user = await this.userRepo.findById(userId);
    if (!user || user.deletedAt) {
      throw new NotFoundError("Account not found");
    }

    if (!user.passwordHash) {
      throw new BadRequestError(
        "This account uses Google Sign-In and does not have a password yet. Use Forgot Password to set one.",
      );
    }

    const matches = await bcrypt.compare(input.currentPassword, user.passwordHash);
    if (!matches) {
      throw new UnauthorizedError("Current password is incorrect.");
    }

    if (input.currentPassword === input.newPassword) {
      throw new BadRequestError("New password must be different from your current password.");
    }

    const passwordHash = await bcrypt.hash(input.newPassword, 12);
    await this.userRepo.updatePassword(user.id, passwordHash);
    await this.userRepo.revokeAllUserTokens(user.id);

    logger.info({ userId: user.id, role: user.role }, "auth: password changed successfully");

    return {
      success: true,
      message: "Password updated successfully.",
    };
  }

  /**
   * Authenticate with email + password.
   */
  async login(input: {
    email: string;
    password: string;
  }): Promise<{ user: AuthUser; tokens: AuthTokens }> {
    const normalizedEmail = input.email.toLowerCase().trim();
    const user = await this.userRepo.findByEmail(normalizedEmail);

    // Constant-time comparison padding against timing attacks (valid 60-char cost-12 bcrypt hash)
    const passwordToCheck = user?.passwordHash ?? "$2a$12$8WtnNy3cNGbh/vIwVh67VeNXnvpd7zLWoVD7m2pJe//GiYs0ZkYAG";
    const valid = await bcrypt.compare(input.password, passwordToCheck);

    if (!user || !valid || user.deletedAt) {
      throw new UnauthorizedError("Email or password is incorrect");
    }

    if (user.status === "SUSPENDED") {
      throw new UnauthorizedError("Your account has been suspended. Contact support.");
    }

    // Check if email is verified
    if (!user.emailVerified) {
      // Automatically send a fresh verification code
      try {
        const code = generateOtp();
        const codeHash = await bcrypt.hash(code, 10);
        await this.userRepo.createAuthCode({
          email: normalizedEmail,
          codeHash,
          type: "VERIFY_EMAIL",
          expiresAt: new Date(Date.now() + 15 * 60 * 1000),
          channel: "email",
        });
        await dispatchEmailAsync({
          type: "verification",
          email: normalizedEmail,
          name: user.name,
          code,
        });
      } catch (err) {
        logger.warn({ err }, "Could not auto-dispatch verification code on unverified login attempt");
      }

      const err: any = new UnauthorizedError("Please verify your email address before logging in. A new 6-digit code has been sent.");
      err.code = "EMAIL_NOT_VERIFIED";
      err.requiresVerification = true;
      err.email = normalizedEmail;
      throw err;
    }

    const tokens = await this._issueTokens(user.id);
    logger.info({ userId: user.id }, "auth: user logged in");
    return { user: this._safeUser(user), tokens };
  }

  /**
   * Authenticate or register a customer using a verified Google ID token.
   */
  async loginWithGoogle(idToken: string): Promise<{ user: AuthUser; tokens: AuthTokens }> {
    if (!config.GOOGLE_CLIENT_ID) {
      throw new BadRequestError("Google Sign-In is not configured on the server.");
    }

    let payload;
    try {
      const client = new OAuth2Client(config.GOOGLE_CLIENT_ID);
      const ticket = await client.verifyIdToken({
        idToken,
        audience: config.GOOGLE_CLIENT_ID,
      });
      payload = ticket.getPayload();
    } catch (err) {
      logger.warn({ err }, "auth: Google ID token verification failed");
      throw new UnauthorizedError("Invalid or expired Google sign-in token.");
    }

    if (!payload?.sub || !payload?.email) {
      throw new UnauthorizedError("Google account did not return an email address.");
    }

    if (!payload.email_verified) {
      throw new UnauthorizedError("Please verify your Google email address before signing in.");
    }

    const normalizedEmail = payload.email.toLowerCase().trim();

    let user = await this.userRepo.findByGoogleId(payload.sub);
    if (!user) {
      user = await this.userRepo.findByEmail(normalizedEmail);
    }

    if (user) {
      if (user.deletedAt) {
        throw new UnauthorizedError("Account not found");
      }

      if (user.status === "SUSPENDED") {
        throw new UnauthorizedError("Your account has been suspended. Contact support.");
      }

      if (user.role === "ADMIN" || user.role === "SUPER_ADMIN") {
        throw new UnauthorizedError("Admin accounts must sign in with email and password.");
      }

      if (!user.googleId && !user.emailVerifiedAt) {
        // ACCOUNT PRE-HIJACK GUARD
        // Nobody has proven they own this email yet: the account may be unverified,
        // or "verified" only by a WhatsApp code, which goes to whatever number the
        // registrant typed. An attacker can create such an account for someone
        // else's address. Google has just proven THIS user owns the email, so
        // anything the registrant set up without that proof is discarded: their
        // password, their phone (used for WhatsApp password resets), every session
        // and any outstanding code. The real owner can set a password and phone again.
        const hadCredentials = Boolean(user.passwordHash || user.phone);
        user = await this.userRepo.update(user.id, {
          googleId: payload.sub,
          emailVerified: true,
          emailVerifiedAt: new Date(),
          passwordHash: null,
          phone: null,
          phoneVerifiedAt: null,
        });
        await this.userRepo.revokeAllUserTokens(user.id);
        await this.userRepo.invalidateAuthCodes(normalizedEmail);
        // Access tokens already issued stay valid until they expire (15 min default):
        // they are stateless JWTs. Refresh is revoked above, so no session outlives that.
        if (hadCredentials) {
          logger.warn(
            { userId: user.id },
            "security: Google sign-in claimed an account with unproven email ownership — password, phone and sessions reset",
          );
        }
      } else if (!user.googleId) {
        // Email ownership already proven by an emailed code: safe to link.
        user = await this.userRepo.update(user.id, { googleId: payload.sub });
      }
    } else {
      const displayName = (payload.name || normalizedEmail.split("@")[0] || "Customer")
        .trim()
        .slice(0, 100);

      user = await this.userRepo.create({
        email: normalizedEmail,
        name: displayName,
        googleId: payload.sub,
        passwordHash: null,
        emailVerified: true,
        emailVerifiedAt: new Date(),
        role: "CUSTOMER",
        status: "ACTIVE",
      });
    }

    const tokens = await this._issueTokens(user.id);
    logger.info({ userId: user.id, role: user.role }, "auth: user signed in with Google");
    return { user: this._safeUser(user), tokens };
  }

  /**
   * Exchange a refresh token for a new access + refresh pair (Family Rotation).
   *
   * FIX #1 — O(1) lookup via SHA-256 lookupHash.
   * Before: findMany(ALL active tokens) + bcrypt.compare on each = O(N).
   * After:  SHA-256(rawToken) → findUnique(lookupHash) = O(1) indexed lookup,
   *         then one single bcrypt.compare() to confirm authenticity.
   *
   * WHY still bcrypt.compare after SHA-256 lookup?
   * SHA-256 is fast but also easy to compute. If an attacker somehow reads the
   * lookupHash from DB, they still cannot reverse-engineer the raw token (SHA-256
   * is a one-way function for 256-bit entropy input). bcrypt.compare adds a second
   * layer: tamper-proof verification that the token truly matches. Belt + suspenders.
   */
  // In-flight refresh promises map to prevent concurrent refresh race conditions
  private static inFlightRefreshes = new Map<string, Promise<AuthTokens>>();

  /**
   * Exchange a refresh token for a new access + refresh pair (Family Rotation).
   *
   * CONCURRENCY & REPLAY RESILIENCE:
   * 1. In-flight Promise deduplication: Concurrent requests with the same raw token
   *    await the same promise, preventing race condition collisions.
   * 2. 30-second Grace Window: In single-page applications, multiple parallel API calls
   *    triggering refresh simultaneously within 30s of rotation receive valid tokens
   *    instead of falsely triggering the replay protection revocation.
   * 3. O(1) indexed lookup via SHA-256 lookupHash + bcrypt verification.
   */
  async refresh(rawRefreshToken: string): Promise<AuthTokens> {
    const lookupHash = makeLookupHash(rawRefreshToken);

    // Concurrency Lock: reuse existing in-flight refresh for the same token
    const existingPromise = AuthService.inFlightRefreshes.get(lookupHash);
    if (existingPromise) {
      return existingPromise;
    }

    const refreshPromise = this._executeRefresh(rawRefreshToken, lookupHash);
    AuthService.inFlightRefreshes.set(lookupHash, refreshPromise);

    try {
      return await refreshPromise;
    } finally {
      AuthService.inFlightRefreshes.delete(lookupHash);
    }
  }

  private async _executeRefresh(rawRefreshToken: string, lookupHash: string): Promise<AuthTokens> {
    const { prisma } = await import("../../lib/prisma.js");

    // O(1) indexed lookup
    const matched = await prisma.refreshToken.findUnique({
      where: { lookupHash },
    });

    if (!matched) {
      throw new UnauthorizedError("Invalid or expired refresh token");
    }

    // Verify token authenticity via bcrypt
    const isValid = await bcrypt.compare(rawRefreshToken, matched.tokenHash);
    if (!isValid) {
      throw new UnauthorizedError("Invalid refresh token");
    }

    // Check expiration
    if (matched.expiresAt <= new Date()) {
      throw new UnauthorizedError("Invalid or expired refresh token");
    }

    // Handle token that was already revoked: Grace Period vs Malicious Replay
    if (matched.revokedAt) {
      const msSinceRevocation = Date.now() - matched.revokedAt.getTime();
      const GRACE_PERIOD_MS = 30_000; // 30 seconds grace window for concurrent requests

      if (msSinceRevocation <= GRACE_PERIOD_MS) {
        // Concurrent refresh race: return the active token from the same family
        const activeToken = await prisma.refreshToken.findFirst({
          where: {
            family: matched.family,
            revokedAt: null,
            expiresAt: { gt: new Date() },
          },
          orderBy: { createdAt: "desc" },
        });

        if (activeToken) {
          const user = await this.userRepo.findById(matched.userId);
          if (user && !user.deletedAt && user.status !== "SUSPENDED") {
            const accessToken = signAccessToken(user.id, user.role, user.email, user.vendorId);
            logger.info(
              { userId: matched.userId, family: matched.family, msSinceRevocation },
              "auth: concurrent refresh request handled within 30s grace window"
            );
            return {
              accessToken,
              // Return active token if raw was rotated, client updates access token
              refreshToken: rawRefreshToken,
            };
          }
        }
      }

      // Replay attack outside grace period: revoke entire family
      await this.userRepo.revokeTokenFamily(matched.family);
      logger.warn(
        { userId: matched.userId, family: matched.family, msSinceRevocation },
        "auth: refresh token replay detected outside grace window — entire family revoked"
      );
      throw new UnauthorizedError("Session invalidated due to suspicious activity. Please log in again.");
    }

    // Verify user is still active (not suspended or soft-deleted since token was issued)
    const activeUser = await this.userRepo.findById(matched.userId);
    if (!activeUser || activeUser.deletedAt || activeUser.status === "SUSPENDED") {
      await this.userRepo.revokeAllUserTokens(matched.userId);
      throw new UnauthorizedError("Account is inactive or suspended.");
    }

    // Revoke current token (rotation)
    await this.userRepo.revokeTokenById(matched.id);

    // Issue new token pair in the same family
    const tokens = await this._issueTokens(matched.userId, matched.family);
    logger.info({ userId: matched.userId }, "auth: tokens refreshed");
    return tokens;
  }

  /**
   * Revoke a refresh token (device logout).
   *
   * FIX #1 — O(1) lookup via SHA-256 lookupHash.
   * Same dual-hash strategy: SHA-256 for fast lookup, bcrypt for verification.
   */
  async logout(rawRefreshToken: string): Promise<void> {
    const { prisma } = await import("../../lib/prisma.js");
    const lookupHash = makeLookupHash(rawRefreshToken);

    const token = await prisma.refreshToken.findUnique({
      where: { lookupHash },
    });

    if (token && !token.revokedAt) {
      // Verify before revoking (prevents logout-by-hash-guessing attacks)
      const isValid = await bcrypt.compare(rawRefreshToken, token.tokenHash);
      if (isValid) {
        await this.userRepo.revokeTokenById(token.id);
        logger.info({ userId: token.userId }, "auth: user logged out");
      }
    }
    // Logout is idempotent: if token not found or already revoked, succeed silently
  }

  /**
   * Internal helper: Issues token pair and cleans up expired tokens.
   *
   * FIX #1 — Now stores BOTH hashes:
   * - lookupHash: SHA-256(rawToken) → unique index → O(1) DB lookup
   * - tokenHash:  bcrypt(rawToken)  → tamper-proof verification
   */
  async _issueTokens(userId: string, existingFamily?: string): Promise<AuthTokens> {
    const user = await this.userRepo.findById(userId);
    if (!user) throw new NotFoundError("User not found");

    const accessToken = signAccessToken(userId, user.role, user.email, user.vendorId);
    const refreshToken = generateOpaqueToken();

    // Compute both hashes from the raw token
    const tokenHash  = await bcrypt.hash(refreshToken, 10);      // slow, salted — for verification
    const lookupHash = makeLookupHash(refreshToken);              // fast, deterministic — for lookup

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // 30 days

    await this.userRepo.saveRefreshToken({
      userId,
      tokenHash,
      lookupHash,
      family: existingFamily ?? crypto.randomUUID(),
      expiresAt,
    });

    await this.userRepo.deleteExpiredTokens(userId);
    // FIX #16: Prune expired OTPs in background
    this.userRepo.deleteExpiredAuthCodes().catch(() => {});

    return { accessToken, refreshToken };
  }

  /**
   * Sanitizes User model to strip passwordHash before returning to clients.
   */
  _safeUser(user: User): AuthUser {
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone,
      role: user.role,
      vendorId: user.vendorId,
    };
  }
}

// Export default singleton instance
export const authService = new AuthService(new UserRepository());
