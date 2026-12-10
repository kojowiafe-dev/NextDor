/**
 * Auth route handlers — the HTTP interface to AuthService.
 *
 * DESIGN DECISION: Thin routes, fat services
 * ───────────────────────────────────────────
 * Route handlers do only:
 *   1. Parse and validate the request (Zod)
 *   2. Call the service
 *   3. Set cookies / format the HTTP response
 *
 * They contain ZERO business logic. "Is the password correct?" is a
 * business question — it lives in AuthService, not here.
 *
 * WHAT IF: We add a GraphQL endpoint or a WebSocket later?
 * The route handlers are the only things that change — the service
 * stays untouched. This is the "ports and adapters" architecture.
 *
 * REFRESH TOKEN COOKIE DESIGN:
 * The refresh token is sent as an httpOnly, SameSite=Strict, Secure cookie.
 * httpOnly = JavaScript cannot read it (XSS protection)
 * SameSite=Strict = Not sent on cross-site requests (CSRF protection)
 * Secure = Only sent over HTTPS (prevents network sniffing)
 *
 * The access token is returned in the JSON body and stored in memory
 * (not localStorage — localStorage is readable by any XSS script).
 */

import type { FastifyPluginAsync } from "fastify";


import { AuthService, authService } from "./auth.service.js";
import {
  registerSchema,
  loginSchema,
  googleAuthSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  verifyEmailSchema,
  resendCodeSchema,
} from "@nextdor/shared";
import { prisma } from "../../lib/prisma.js";
import bcrypt from "bcryptjs";
import { AuditService } from "../audit/audit.service.js";
import { evictUserAuthCache, requireAuth, requireSuperAdmin } from "../../lib/auth.guards.js";

const REFRESH_COOKIE_NAME = "refresh_token";

// Cookie options — production-hardened
function refreshCookieOptions(maxAgeMs: number) {
  return {
    httpOnly: true,                          // Not readable by JS
    secure: process.env.NODE_ENV === "production", // HTTPS only in prod
    sameSite: (process.env.NODE_ENV === "production" ? "strict" : "lax") as any, // "lax" in dev so cross-port localhost works
    path: "/",                               // Send to all routes so refresh is never missed
    maxAge: maxAgeMs,                        // 30 days in ms
  };
}

const REFRESH_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days

export const authRoutes: FastifyPluginAsync = async (app) => {

  /**
   * POST /auth/register
   * Rate limit: 5 per 15 minutes per IP
   */
  app.post(
    "/register",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        description: "Register a new user account and receive verification OTP",
        tags: ["Auth"],
        body: {
          type: "object",
          required: ["name", "email", "password"],
          properties: {
            name: { type: "string", minLength: 2, example: "Kojo Wiafe" },
            email: { type: "string", format: "email", example: "kojo@nextdor.com" },
            password: { type: "string", minLength: 8, example: "Password123!" },
            phone: { type: "string", example: "+233241234567" },
          },
        },
      },
    },
    async (req, reply) => {
      const body = registerSchema.parse(req.body);

      try {
        const result = await authService.register(body);

        req.log.info(
          { ip: req.ip, userId: result.user.id, email: result.user.email, userAgent: req.headers["user-agent"] },
          "security: user registered, verification code dispatched"
        );

        reply.status(201).send({
          success: true,
          data: {
            user: result.user,
            requiresVerification: true,
            email: result.email,
            otpChannel: result.otpChannel,
            message: "Account created! A 6-digit verification code has been sent to your email.",
          },
        });
      } catch (err: any) {
        req.log.warn(
          { ip: req.ip, email: body.email, err: err.message, userAgent: req.headers["user-agent"] },
          "security: registration failed"
        );
        throw err;
      }
    },
  );

  /**
   * POST /auth/verify-email
   * Validates 6-digit OTP code, activates user account, and issues authentication tokens.
   */
  app.post(
    "/verify-email",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        description: "Verify email address using 6-digit OTP code",
        tags: ["Auth"],
      },
    },
    async (req, reply) => {
      const body = verifyEmailSchema.parse(req.body);

      try {
        const { user, tokens } = await authService.verifyEmail(body);

        req.log.info(
          { ip: req.ip, userId: user.id, email: user.email, userAgent: req.headers["user-agent"] },
          "security: email verified and session activated"
        );

        reply
          .setCookie(REFRESH_COOKIE_NAME, tokens.refreshToken, refreshCookieOptions(REFRESH_MAX_AGE))
          .status(200)
          .send({
            success: true,
            data: {
              user,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
            },
          });
      } catch (err: any) {
        req.log.warn(
          { ip: req.ip, email: body.email, err: err.message, userAgent: req.headers["user-agent"] },
          "security: email verification failed"
        );
        throw err;
      }
    },
  );

  /**
   * POST /auth/resend-code
   * Resends a 6-digit verification or reset code (rate-limited with 60s cooldown).
   */
  app.post(
    "/resend-code",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        description: "Resend 6-digit verification or reset code",
        tags: ["Auth"],
      },
    },
    async (req, reply) => {
      const body = resendCodeSchema.parse(req.body);

      if (body.type === "RESET_PASSWORD") {
        const result = await authService.forgotPassword(body.email);
        return reply.send({ success: true, message: result.message, channel: result.channel });
      }

      const result = await authService.resendVerificationCode(body.email);
      return reply.send({ success: true, message: result.message, channel: result.channel });
    },
  );

  /**
   * POST /auth/forgot-password
   * Emails a 6-digit password recovery code to the registered address.
   */
  app.post(
    "/forgot-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        description: "Request password reset code",
        tags: ["Auth"],
      },
    },
    async (req, reply) => {
      const body = forgotPasswordSchema.parse(req.body);
      const result = await authService.forgotPassword(body.email);
      return reply.send({ success: true, message: result.message, channel: result.channel });
    },
  );

  /**
   * POST /auth/reset-password
   * Validates 6-digit reset code, sets new password, and revokes all active sessions.
   */
  app.post(
    "/reset-password",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        description: "Reset password using 6-digit recovery code",
        tags: ["Auth"],
      },
    },
    async (req, reply) => {
      const body = resetPasswordSchema.parse(req.body);
      const result = await authService.resetPassword({
        email: body.email,
        code: body.code,
        password: body.password,
      });
      return reply.send({ success: true, message: result.message });
    },
  );

  /**
   * POST /auth/change-password
   * Authenticated password change for all roles (Customer, Vendor, Admin, Super Admin).
   */
  app.post(
    "/change-password",
    {
      preHandler: requireAuth,
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        description: "Change password for the currently authenticated user",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const body = changePasswordSchema.parse(req.body);
      const result = await authService.changePassword(req.authUser!.userId, body);
      // Every other session has just been revoked; this device gets a new one.
      return reply
        .setCookie(REFRESH_COOKIE_NAME, result.tokens.refreshToken, refreshCookieOptions(REFRESH_MAX_AGE))
        .send({
          success: true,
          message: result.message,
          data: {
            accessToken: result.tokens.accessToken,
            refreshToken: result.tokens.refreshToken,
          },
        });
    },
  );

  /**
   * POST /auth/login
   * Rate limit: 10 per 15 minutes per IP
   */
  app.post(
    "/login",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        description: "Authenticate with email and password",
        tags: ["Auth"],
        body: {
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email", example: "kojo@nextdor.com" },
            password: { type: "string", minLength: 1, example: "Password123!" },
          },
        },
      },
    },
    async (req, reply) => {
      const body = loginSchema.parse(req.body);

      try {
        const { user, tokens } = await authService.login(body);

        req.log.info(
          { ip: req.ip, userId: user.id, email: user.email, role: user.role, userAgent: req.headers["user-agent"] },
          "security: user logged in successfully"
        );

        reply
          .setCookie(REFRESH_COOKIE_NAME, tokens.refreshToken, refreshCookieOptions(REFRESH_MAX_AGE))
          .send({
            success: true,
            data: {
              user,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
            },
          });
      } catch (err: any) {
        if (err?.code === "EMAIL_NOT_VERIFIED") {
          return reply.status(403).send({
            success: false,
            error: {
              code: "EMAIL_NOT_VERIFIED",
              message: "Please verify your email address to continue. A fresh 6-digit code has been sent.",
            },
            data: {
              requiresVerification: true,
              email: err.email,
            },
          });
        }

        req.log.warn(
          { ip: req.ip, email: body.email, err: err.message, userAgent: req.headers["user-agent"] },
          "security: failed login attempt"
        );
        throw err;
      }
    },
  );

  /**
   * POST /auth/google
   * Authenticate or register using a Google ID token.
   */
  app.post(
    "/google",
    {
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        description: "Authenticate or register with Google ID token",
        tags: ["Auth"],
        body: {
          type: "object",
          required: ["idToken"],
          properties: {
            idToken: { type: "string", minLength: 10 },
          },
        },
      },
    },
    async (req, reply) => {
      const body = googleAuthSchema.parse(req.body);

      try {
        const { user, tokens } = await authService.loginWithGoogle(body.idToken);

        req.log.info(
          { ip: req.ip, userId: user.id, email: user.email, role: user.role, userAgent: req.headers["user-agent"] },
          "security: user signed in with Google"
        );

        reply
          .setCookie(REFRESH_COOKIE_NAME, tokens.refreshToken, refreshCookieOptions(REFRESH_MAX_AGE))
          .send({
            success: true,
            data: {
              user,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
            },
          });
      } catch (err: any) {
        req.log.warn(
          { ip: req.ip, err: err.message, userAgent: req.headers["user-agent"] },
          "security: failed Google sign-in attempt"
        );
        throw err;
      }
    },
  );

  /**
   * POST /auth/refresh
   * Reads refresh token from cookie — no body required.
   *
   * DESIGN: The client sends this silently in the background when the
   * access token expires (the 401 response triggers an automatic retry
   * with a refresh). The user never sees a login page — their session
   * just extends automatically.
   */
  app.post(
    "/refresh",
    {
      config: { rateLimit: { max: 30, timeWindow: "15 minutes" } },
      schema: {
        description: "Refresh access token using the httpOnly cookie or fallback token",
        tags: ["Auth"],
      },
    },
    async (req, reply) => {
      const rawToken =
        req.cookies[REFRESH_COOKIE_NAME] ||
        (req.body as any)?.refreshToken ||
        (req.headers["x-refresh-token"] as string);

      if (!rawToken) {
        return reply.status(401).send({
          success: false,
          error: { code: "UNAUTHORIZED", message: "No refresh token provided" },
        });
      }

      const tokens = await authService.refresh(rawToken);

      req.log.info({ ip: req.ip }, "security: session token refreshed");

      reply
        .setCookie(REFRESH_COOKIE_NAME, tokens.refreshToken, refreshCookieOptions(REFRESH_MAX_AGE))
        .send({
          success: true,
          data: {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
          },
        });
    },
  );

  /**
   * POST /auth/logout
   * Revokes the refresh token and clears the cookie.
   *
   * WHAT IF: The client's cookie is already gone (cleared by browser)?
   * We return 200 anyway — logout is idempotent. "Already logged out"
   * is a success state, not an error.
   */
  app.post(
    "/logout",
    {
      schema: {
        description: "Log out and revoke the session refresh token",
        tags: ["Auth"],
      },
    },
    async (req, reply) => {
      const rawToken =
        req.cookies[REFRESH_COOKIE_NAME] ||
        (req.body as any)?.refreshToken ||
        (req.headers["x-refresh-token"] as string);

      if (rawToken) {
        await authService.logout(rawToken);
      }

      req.log.info({ ip: req.ip }, "security: user logged out, session terminated");

      // Clear the cookie by setting maxAge to 0
      reply
        .setCookie(REFRESH_COOKIE_NAME, "", {
          ...refreshCookieOptions(0),
          maxAge: 0,
        })
        .send({ success: true, data: null });
    },
  );



  /**
   * GET /auth/me
   * Returns the currently authenticated user from the access token.
   * Used by the frontend on page load to restore session state.
   */
  app.get(
    "/me",
    {
      preHandler: requireAuth,
      schema: {
        description: "Get currently authenticated user details",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
      },
    },
    async (req, reply) => {
      const user = await prisma.user.findUnique({
        where: { id: req.authUser!.userId },
        select: {
          id: true,
          email: true,
          name: true,
          phone: true,
          role: true,
          vendorId: true,
          status: true,
          deletedAt: true,
        },
      });

      if (!user || user.deletedAt || user.status === "SUSPENDED") {
        return reply.status(401).send({
          success: false,
          error: { code: "UNAUTHORIZED", message: "Account is inactive or suspended" },
        });
      }

      const { deletedAt: _deletedAt, ...safeUser } = user;
      return reply.send({ success: true, data: { user: safeUser } });
    },
  );

  // ─── SUPER ADMIN: ADMINISTRATOR MANAGEMENT ──────────────────────────────

  /**
   * GET /auth/admins
   * Super Admin lists all platform administrators and staff.
   */
  app.get(
    "/admins",
    {
      preHandler: requireSuperAdmin,
      schema: {
        description: "List all administrators (Super Admin only)",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
      },
    },
    async (_req, reply) => {
      const admins = await prisma.user.findMany({
        where: {
          role: { in: ["SUPER_ADMIN", "ADMIN"] },
          deletedAt: null,
        },
        select: {
          id: true,
          email: true,
          name: true,
          phone: true,
          role: true,
          status: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { createdAt: "asc" },
      });

      return reply.send({ success: true, data: { admins } });
    }
  );

  /**
   * POST /auth/admins
   * Super Admin invites or creates a new Operations Admin.
   */
  app.post(
    "/admins",
    {
      preHandler: requireSuperAdmin,
      schema: {
        description: "Create an Operations Admin account (Super Admin only)",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["name", "email", "password"],
          properties: {
            name: { type: "string", minLength: 2 },
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 8 },
            phone: { type: "string" },
            role: { type: "string", enum: ["ADMIN"], default: "ADMIN" },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { name: string; email: string; password: string; phone?: string; role?: string };
      const normalizedEmail = body.email.toLowerCase().trim();

      const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (existing) {
        return reply.status(409).send({ success: false, error: { message: "An account with this email already exists" } });
      }

      const passwordHash = await bcrypt.hash(body.password, 12);
      const newAdmin = await prisma.user.create({
        data: {
          name: body.name.trim(),
          email: normalizedEmail,
          passwordHash,
          phone: body.phone?.trim() || null,
          role: "ADMIN",
          status: "ACTIVE",
          emailVerified: true,
        },
        select: {
          id: true,
          email: true,
          name: true,
          phone: true,
          role: true,
          status: true,
          createdAt: true,
        },
      });

      await AuditService.log({
        userId: req.authUser!.userId,
        userEmail: req.authUser!.email,
        action: "ADMIN_CREATED",
        entity: "User",
        entityId: newAdmin.id,
        details: {
          adminName: newAdmin.name,
          adminEmail: newAdmin.email,
          role: newAdmin.role,
        },
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      return reply.status(201).send({ success: true, data: { admin: newAdmin } });
    }
  );

  /**
   * PATCH /auth/admins/:id/status
   * Super Admin updates an Operations Admin status (ACTIVE / SUSPENDED).
   */
  app.patch(
    "/admins/:id/status",
    {
      preHandler: requireSuperAdmin,
      schema: {
        description: "Update administrator status (Super Admin only)",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
        body: {
          type: "object",
          required: ["status"],
          properties: {
            status: { type: "string", enum: ["ACTIVE", "SUSPENDED"] },
          },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as { status: "ACTIVE" | "SUSPENDED" };

      if (id === req.authUser!.userId) {
        return reply.status(400).send({ success: false, error: { message: "You cannot change your own account status" } });
      }

      const target = await prisma.user.findUnique({ where: { id } });
      if (!target) {
        return reply.status(404).send({ success: false, error: { message: "Administrator not found" } });
      }

      if (target.role === "SUPER_ADMIN") {
        return reply.status(400).send({ success: false, error: { message: "Cannot modify status of another Super Admin" } });
      }

      const updated = await prisma.user.update({
        where: { id },
        data: { status: body.status },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          status: true,
          updatedAt: true,
        },
      });

      // SECURITY: Immediately evict in-memory user state cache and revoke refresh tokens on suspension
      evictUserAuthCache(id);
      if (body.status === "SUSPENDED") {
        await prisma.refreshToken.updateMany({
          where: { userId: id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      await AuditService.log({
        userId: req.authUser!.userId,
        userEmail: req.authUser!.email,
        action: body.status === "SUSPENDED" ? "ADMIN_DEACTIVATED" : "ADMIN_REACTIVATED",
        entity: "User",
        entityId: id,
        details: {
          targetEmail: target.email,
          previousStatus: target.status,
          newStatus: body.status,
        },
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      return reply.send({ success: true, data: { admin: updated } });
    }
  );

  /**
   * GET /auth/audit-logs
   * Super Admin retrieves chronological audit trail ("who updated what").
   */
  app.get(
    "/audit-logs",
    {
      preHandler: requireSuperAdmin,
      schema: {
        description: "List platform audit logs (Super Admin only)",
        tags: ["Auth"],
        security: [{ bearerAuth: [] }],
        querystring: {
          type: "object",
          properties: {
            action: { type: "string" },
            entity: { type: "string" },
            search: { type: "string" },
            page: { type: "integer", default: 1, minimum: 1 },
            limit: { type: "integer", default: 25, minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      const query = req.query as {
        action?: string;
        entity?: string;
        search?: string;
        page?: number;
        limit?: number;
      };

      const result = await AuditService.listLogs(query);
      return reply.send({ success: true, data: result });
    }
  );
};

