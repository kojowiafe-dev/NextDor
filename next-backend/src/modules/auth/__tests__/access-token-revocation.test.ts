/**
 * Regression: access tokens outliving "sign out everywhere".
 *
 * Password change, password reset, a Google sign-in claiming an account, and
 * refresh-token replay all revoked refresh tokens, but access tokens already
 * issued kept working until they expired (15 minutes): an attacker holding one
 * kept access after the owner changed the password.
 *
 * Access tokens now carry the user's token version ("tv"). Signing out
 * everywhere bumps the version, and the auth guard rejects older tokens.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://test:test@localhost:5432/test",
    JWT_SECRET: "t".repeat(64),
    PAYSTACK_SECRET_KEY: "sk_test_token_revocation_secret",
    PAYSTACK_PUBLIC_KEY: "pk_test_token_revocation_public",
    ARKESEL_API_KEY: "test-arkesel",
    CORS_ORIGINS: "http://localhost:3000",
    WOOCOMMERCE_STORE_URL: "https://example.com",
    CLOUDINARY_CLOUD_NAME: "test",
    CLOUDINARY_API_KEY: "test",
    CLOUDINARY_API_SECRET: "test",
  });
  // One user in a fake database.
  const db = {
    user: {
      id: "user-1",
      status: "ACTIVE",
      deletedAt: null as Date | null,
      role: "CUSTOMER",
      vendorId: null as string | null,
      tokenVersion: 0,
      ownedVendor: null,
    },
    revokedRefreshTokens: 0,
  };
  const prisma = {
    user: {
      findUnique: vi.fn(async () => ({ ...db.user })),
      update: vi.fn(async ({ data }: any) => {
        if (data.tokenVersion?.increment) db.user.tokenVersion += data.tokenVersion.increment;
        return { ...db.user };
      }),
    },
    refreshToken: {
      updateMany: vi.fn(async () => {
        db.revokedRefreshTokens += 1;
        return { count: 1 };
      }),
    },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  return { db, prisma };
});

vi.mock("../../../lib/prisma.js", () => ({ prisma: h.prisma }));

const { AuthService } = await import("../auth.service.js");
const { UserRepository } = await import("../user.repository.js");
const { requireAuth, authenticate } = await import("../../../lib/auth.guards.js");
const { evictUserAuthCache } = await import("../../../lib/auth.cache.js");

function request(token?: string) {
  return { headers: token ? { authorization: `Bearer ${token}` } : {} } as any;
}

function reply() {
  const r = {
    statusCode: 0,
    body: undefined as any,
    status(code: number) {
      r.statusCode = code;
      return r;
    },
    send(body: unknown) {
      r.body = body;
      return r;
    },
  };
  return r;
}

async function guard(token: string) {
  const req = request(token);
  const res = reply();
  await requireAuth(req, res as any);
  return { req, res };
}

function tokenAtCurrentVersion() {
  return AuthService.signAccessToken("user-1", "CUSTOMER", "a@b.com", null, h.db.user.tokenVersion);
}

beforeEach(() => {
  h.db.user.tokenVersion = 0;
  h.db.user.status = "ACTIVE";
  h.db.revokedRefreshTokens = 0;
  evictUserAuthCache("user-1");
  vi.clearAllMocks();
});

describe("access tokens and the user's token version", () => {
  it("are accepted while they carry the current version", async () => {
    const { req, res } = await guard(tokenAtCurrentVersion());
    expect(res.statusCode).toBe(0);
    expect(req.authUser.userId).toBe("user-1");
  });

  it("stop working immediately after the user is signed out everywhere", async () => {
    const token = tokenAtCurrentVersion();
    expect((await guard(token)).res.statusCode).toBe(0); // also fills the 15s cache

    await new UserRepository().revokeAllUserTokens("user-1");

    const { req, res } = await guard(token);
    expect(res.statusCode).toBe(401);
    expect(res.body.error.message).toMatch(/sign in again/i);
    expect(req.authUser).toBeUndefined();
    expect(h.db.revokedRefreshTokens).toBe(1);
  });

  it("issued after the sign-out work normally", async () => {
    await new UserRepository().revokeAllUserTokens("user-1");
    expect((await guard(tokenAtCurrentVersion())).res.statusCode).toBe(0);
  });

  it("issued before this change (no version) keep working until the first sign-out", async () => {
    const jwt = (await import("jsonwebtoken")).default;
    const legacy = jwt.sign({ sub: "user-1", role: "CUSTOMER" }, "t".repeat(64), {
      algorithm: "HS256",
      expiresIn: "15m",
    });
    expect((await guard(legacy)).res.statusCode).toBe(0);

    await new UserRepository().revokeAllUserTokens("user-1");
    evictUserAuthCache("user-1");
    expect((await guard(legacy)).res.statusCode).toBe(401);
  });

  it("are refused by authenticate() once outdated, as used by sync, courier and vendor routes", async () => {
    const token = tokenAtCurrentVersion();
    expect(await authenticate(request(token))).toMatchObject({ userId: "user-1" });

    await new UserRepository().invalidateAccessTokens("user-1");

    expect(await authenticate(request(token))).toBeNull();
    expect(h.db.revokedRefreshTokens).toBe(0); // refresh tokens untouched
  });

  it("still report suspension as suspension", async () => {
    const token = tokenAtCurrentVersion();
    h.db.user.status = "SUSPENDED";
    const { res } = await guard(token);
    expect(res.statusCode).toBe(401);
    expect(res.body.error.message).toMatch(/suspended/i);
  });
});
