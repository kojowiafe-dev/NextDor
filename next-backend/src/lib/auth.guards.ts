/**
 * Shared authentication / authorization guards (Fastify preHandlers).
 *
 * WHY THIS FILE EXISTS
 * ────────────────────
 * Bearer-token parsing and role checks were previously copy-pasted into
 * order, product, auth, admin and vendor routes — each copy with slightly
 * different behaviour (some returned 403 for a missing token, some 401, some
 * leaked the raw jwt error). One implementation = one place to audit.
 *
 * SEMANTICS (consistent everywhere)
 *   401 UNAUTHORIZED → no / invalid / expired access token (client should refresh)
 *   403 FORBIDDEN    → valid token, insufficient role
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { AuthService } from "../modules/auth/auth.service.js";
import { prisma } from "./prisma.js";
import {
  evictUserAuthCache,
  getCachedUserState,
  setCachedUserState,
  USER_STATE_CACHE_TTL_MS,
} from "./auth.cache.js";

export { evictUserAuthCache };

export type Role = "CUSTOMER" | "VENDOR_OWNER" | "VENDOR_STAFF" | "ADMIN" | "SUPER_ADMIN";

export interface AuthUser {
  userId: string;
  role: Role | string;
  email?: string;
  vendorId?: string;
  /** The user's token version when the access token was issued (0 for older tokens). */
  tokenVersion?: number;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Populated by requireAuth / optionalAuth / requireRole. */
    authUser?: AuthUser;
  }
}

export const ADMIN_ROLES: readonly Role[] = ["ADMIN", "SUPER_ADMIN"];
export const VENDOR_ROLES: readonly Role[] = ["VENDOR_OWNER", "VENDOR_STAFF", "ADMIN", "SUPER_ADMIN"];

/** Parses and verifies the Bearer token. Returns null when absent or invalid. */
export function extractUser(req: FastifyRequest): AuthUser | null {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  try {
    const payload = AuthService.verifyAccessToken(header.slice(7));
    return {
      userId: payload.sub,
      role: payload.role,
      email: payload.email,
      vendorId: payload.vendorId,
      tokenVersion: payload.tv ?? 0,
    };
  } catch {
    return null;
  }
}

function unauthorized(reply: FastifyReply, message = "Authentication required") {
  return reply.status(401).send({ success: false, error: { code: "UNAUTHORIZED", message } });
}

function forbidden(reply: FastifyReply, message: string) {
  return reply.status(403).send({ success: false, error: { code: "FORBIDDEN", message } });
}

type LiveCheck = { user: AuthUser } | { rejected: string };

const INACTIVE = "Account is inactive or suspended";
const SIGNED_OUT = "Session has ended. Please sign in again.";

/**
 * Checks the token's user against the database (cached 15s): the account must
 * be active, and the token must carry the user's current token version, so a
 * "sign out everywhere" also stops access tokens that have not expired yet.
 */
async function verifyActiveUserState(user: AuthUser): Promise<LiveCheck> {
  const now = Date.now();
  const cached = getCachedUserState(user.userId, now);
  if (cached) {
    if (!cached.active) return { rejected: INACTIVE };
    if ((user.tokenVersion ?? 0) !== cached.tokenVersion) return { rejected: SIGNED_OUT };
    return {
      user: {
        ...user,
        role: cached.role,
        vendorId: cached.vendorId ?? user.vendorId,
      },
    };
  }

  try {
    const dbUser = await prisma.user.findUnique({
      where: { id: user.userId },
      select: {
        status: true,
        deletedAt: true,
        role: true,
        vendorId: true,
        tokenVersion: true,
        ownedVendor: { select: { id: true } },
      },
    });

    const active = Boolean(dbUser && !dbUser.deletedAt && dbUser.status === "ACTIVE");
    const resolvedVendorId = dbUser?.vendorId ?? dbUser?.ownedVendor?.id ?? user.vendorId;
    const role = dbUser?.role ?? user.role;
    const tokenVersion = dbUser?.tokenVersion ?? 0;

    setCachedUserState(user.userId, {
      active,
      role,
      vendorId: resolvedVendorId,
      tokenVersion,
      expiresAt: now + USER_STATE_CACHE_TTL_MS,
    });

    if (!active) return { rejected: INACTIVE };
    if ((user.tokenVersion ?? 0) !== tokenVersion) return { rejected: SIGNED_OUT };
    return {
      user: {
        ...user,
        role,
        vendorId: resolvedVendorId,
      },
    };
  } catch {
    // On transient DB connection blip, fall back to verified JWT claims
    return { user };
  }
}

/**
 * The signed-in user behind the request's Bearer token, checked against the
 * database like requireAuth, or null. For routes that accept a token
 * optionally or alongside another credential (sync secret, courier webhook).
 */
export async function authenticate(req: FastifyRequest): Promise<AuthUser | null> {
  const tokenUser = extractUser(req);
  if (!tokenUser) return null;
  const check = await verifyActiveUserState(tokenUser);
  return "user" in check ? check.user : null;
}

/** Requires any valid access token and an active (non-suspended) user account. */
export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const tokenUser = extractUser(req);
  if (!tokenUser) return unauthorized(reply);
  const check = await verifyActiveUserState(tokenUser);
  if ("rejected" in check) return unauthorized(reply, check.rejected);
  req.authUser = check.user;
}

/** Attaches the user when a valid token is present; never rejects. */
export async function optionalAuth(req: FastifyRequest) {
  const user = await authenticate(req);
  if (user) req.authUser = user;
}

/** Requires a valid token whose live role is one of `roles` and account is active. */
export function requireRole(roles: readonly string[], message = "Insufficient permissions") {
  return async function roleGuard(req: FastifyRequest, reply: FastifyReply) {
    const tokenUser = extractUser(req);
    if (!tokenUser) return unauthorized(reply);
    const check = await verifyActiveUserState(tokenUser);
    if ("rejected" in check) return unauthorized(reply, check.rejected);
    if (!roles.includes(check.user.role)) return forbidden(reply, message);
    req.authUser = check.user;
  };
}

export const requireAdmin = requireRole(ADMIN_ROLES, "Admin access required");
export const requireVendor = requireRole(VENDOR_ROLES, "Vendor access required");
export const requireSuperAdmin = requireRole(["SUPER_ADMIN"], "Super Admin authorization required");

/**
 * Resolves the vendor (tenant) an authenticated user acts for.
 * Prefers the claim embedded in the token; falls back to the database for tokens
 * issued before the user was attached to a store. Returns null when none.
 */
export async function resolveVendorId(user: AuthUser): Promise<string | null> {
  if (user.vendorId) return user.vendorId;
  const row = await prisma.user.findUnique({
    where: { id: user.userId },
    select: { vendorId: true, ownedVendor: { select: { id: true } } },
  });
  return row?.vendorId ?? row?.ownedVendor?.id ?? null;
}
