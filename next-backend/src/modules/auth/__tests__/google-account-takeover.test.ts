/**
 * Regression: account pre-hijacking through Google sign-in.
 *
 * Attack: register victim@gmail.com with the attacker's password and WhatsApp
 * number, confirm the signup code over WhatsApp (which marked the account
 * "emailVerified" without proving the email). When the victim later signs in
 * with Google, the account was linked and the attacker's password and phone
 * kept working.
 *
 * No database needed: the repository is an in-memory fake and Google's ID-token
 * check is stubbed.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://test:test@localhost:5432/test",
    JWT_SECRET: "t".repeat(64),
    PAYSTACK_SECRET_KEY: "sk_test_google_takeover_secret",
    PAYSTACK_PUBLIC_KEY: "pk_test_google_takeover_public",
    ARKESEL_API_KEY: "test-arkesel",
    CORS_ORIGINS: "http://localhost:3000",
    WOOCOMMERCE_STORE_URL: "https://example.com",
    CLOUDINARY_CLOUD_NAME: "test",
    CLOUDINARY_API_KEY: "test",
    CLOUDINARY_API_SECRET: "test",
    GOOGLE_CLIENT_ID: "test-google-client-id.apps.googleusercontent.com",
  });
  return {
    googlePayload: {} as Record<string, unknown>,
    prismaUserUpdate: vi.fn(async (args: any) => args),
  };
});

vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    async verifyIdToken() {
      return { getPayload: () => h.googlePayload };
    }
  },
}));
vi.mock("../../../lib/prisma.js", () => ({ prisma: { user: { update: h.prismaUserUpdate } } }));
vi.mock("../../../lib/email.queue.js", () => ({ dispatchEmailAsync: vi.fn(async () => undefined) }));
vi.mock("../../../lib/whatsapp.js", () => ({ WhatsAppService: { sendOtp: vi.fn(async () => undefined) } }));

const bcrypt = (await import("bcryptjs")).default;
const { AuthService } = await import("../auth.service.js");
const { UserRepository } = await import("../user.repository.js");

const EMAIL = "victim@gmail.com";

function baseUser(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    email: EMAIL,
    name: "Registrant",
    role: "CUSTOMER",
    status: "ACTIVE",
    vendorId: null,
    deletedAt: null,
    googleId: null,
    passwordHash: "$2a$12$attackerPasswordHashxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    phone: "+233200000000",
    phoneVerifiedAt: new Date("2026-12-01"),
    emailVerified: true, // "verified" via a WhatsApp code
    emailVerifiedAt: null as Date | null,
    ...overrides,
  };
}

function fakeRepo(user: ReturnType<typeof baseUser> | null) {
  const state = { user };
  const repo = {
    state,
    findByGoogleId: vi.fn(async (sub: string) => (state.user?.googleId === sub ? state.user : null)),
    findByEmail: vi.fn(async (email: string) => (state.user?.email === email ? state.user : null)),
    findById: vi.fn(async () => state.user),
    update: vi.fn(async (_id: string, data: Record<string, unknown>) => {
      state.user = { ...state.user!, ...data } as any;
      return state.user;
    }),
    create: vi.fn(async (data: Record<string, unknown>) => {
      state.user = { ...baseUser(), id: "user-new", phone: null, phoneVerifiedAt: null, ...data } as any;
      return state.user;
    }),
    revokeAllUserTokens: vi.fn(async () => 1),
    invalidateAuthCodes: vi.fn(async () => undefined),
    markEmailOwnershipProven: vi.fn(async () => state.user),
    updatePassword: vi.fn(async () => state.user),
    markAuthCodeUsed: vi.fn(async () => undefined),
    incrementAuthCodeAttempts: vi.fn(async () => undefined),
    findLatestValidAuthCode: vi.fn(),
  };
  return repo;
}

function makeService(repo: ReturnType<typeof fakeRepo>) {
  const service = new AuthService(repo as any);
  vi.spyOn(service, "_issueTokens").mockResolvedValue({ accessToken: "a", refreshToken: "r" });
  return service;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.googlePayload = { sub: "google-sub-1", email: EMAIL, email_verified: true, name: "Real Owner" };
});

describe("Google sign-in to an existing account", () => {
  it("strips credentials planted on an account whose email ownership was never proven", async () => {
    const repo = fakeRepo(baseUser());
    await makeService(repo).loginWithGoogle("id-token");

    const u = repo.state.user!;
    expect(u.googleId).toBe("google-sub-1");
    expect(u.emailVerifiedAt).toBeInstanceOf(Date);
    expect(u.passwordHash).toBeNull(); // attacker's password no longer works
    expect(u.phone).toBeNull(); // attacker can't reset via WhatsApp
    expect(u.phoneVerifiedAt).toBeNull();
    expect(repo.revokeAllUserTokens).toHaveBeenCalledWith("user-1"); // attacker sessions ended
    expect(repo.invalidateAuthCodes).toHaveBeenCalledWith(EMAIL); // in-flight reset codes burned
  });

  it("also claims an account that was never verified at all", async () => {
    const repo = fakeRepo(baseUser({ emailVerified: false, phoneVerifiedAt: null }));
    await makeService(repo).loginWithGoogle("id-token");
    expect(repo.state.user!.passwordHash).toBeNull();
    expect(repo.state.user!.emailVerified).toBe(true);
  });

  it("links without touching credentials when the email was proven by an emailed code", async () => {
    const proven = new Date("2026-11-01");
    const repo = fakeRepo(baseUser({ emailVerifiedAt: proven }));
    const before = repo.state.user!;
    await makeService(repo).loginWithGoogle("id-token");

    const u = repo.state.user!;
    expect(u.googleId).toBe("google-sub-1");
    expect(u.passwordHash).toBe(before.passwordHash);
    expect(u.phone).toBe(before.phone);
    expect(u.emailVerifiedAt).toBe(proven);
    expect(repo.revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it("leaves an already-linked Google account alone", async () => {
    const repo = fakeRepo(baseUser({ googleId: "google-sub-1", emailVerifiedAt: null }));
    await makeService(repo).loginWithGoogle("id-token");
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.revokeAllUserTokens).not.toHaveBeenCalled();
  });

  it("records proof of ownership on brand-new Google accounts", async () => {
    const repo = fakeRepo(null);
    await makeService(repo).loginWithGoogle("id-token");
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ googleId: "google-sub-1", emailVerifiedAt: expect.any(Date) }),
    );
  });
});

describe("Password reset", () => {
  async function codeFor(channel: "email" | "whatsapp") {
    return {
      id: "code-1",
      email: EMAIL,
      code_hash: await bcrypt.hash("123456", 4),
      type: "RESET_PASSWORD",
      channel,
      expires_at: new Date(Date.now() + 60_000),
      used_at: null,
      attempts: 0,
      created_at: new Date(),
    };
  }

  it("an emailed code on an unproven account proves ownership and drops the unproven phone", async () => {
    const repo = fakeRepo(baseUser());
    repo.findLatestValidAuthCode.mockResolvedValue(await codeFor("email"));
    await makeService(repo).resetPassword({ email: EMAIL, code: "123456", password: "N3w-password!" });

    expect(repo.state.user!.emailVerifiedAt).toBeInstanceOf(Date);
    expect(repo.state.user!.phone).toBeNull();
    expect(repo.invalidateAuthCodes).toHaveBeenCalledWith(EMAIL);
  });

  it("a WhatsApp code resets the password but proves nothing about the email", async () => {
    const repo = fakeRepo(baseUser());
    repo.findLatestValidAuthCode.mockResolvedValue(await codeFor("whatsapp"));
    await makeService(repo).resetPassword({ email: EMAIL, code: "123456", password: "N3w-password!" });

    expect(repo.state.user!.emailVerifiedAt).toBeNull();
    expect(repo.markEmailOwnershipProven).not.toHaveBeenCalled();
    expect(repo.state.user!.phone).toBe("+233200000000");
  });
});

describe("UserRepository.markEmailVerified", () => {
  it("records email ownership only for codes delivered by email", async () => {
    const repo = new UserRepository();

    await repo.markEmailVerified("u", "whatsapp");
    const whatsapp = h.prismaUserUpdate.mock.calls[0][0].data;
    expect(whatsapp).toMatchObject({ emailVerified: true, phoneVerifiedAt: expect.any(Date) });
    expect(whatsapp).not.toHaveProperty("emailVerifiedAt");

    await repo.markEmailVerified("u", "email");
    expect(h.prismaUserUpdate.mock.calls[1][0].data).toMatchObject({
      emailVerified: true,
      emailVerifiedAt: expect.any(Date),
    });

    // Codes issued before channels were recorded prove nothing.
    await repo.markEmailVerified("u", null);
    expect(h.prismaUserUpdate.mock.calls[2][0].data).toEqual({ emailVerified: true });
  });
});
