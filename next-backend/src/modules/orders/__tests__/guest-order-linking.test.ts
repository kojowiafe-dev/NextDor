/**
 * Regression: guest orders exposed to whoever registered the email first.
 *
 * Attack: register victim@gmail.com without proving the address (for example
 * by confirming the signup code over WhatsApp). The victim later checks out as
 * a guest with that email. The order was attached to the attacker's account,
 * and the attacker's order list also matched any guest order by email, showing
 * the victim's name, phone and delivery address.
 *
 * Guest orders now join an account only once its holder has proven they own
 * the email (users.emailVerifiedAt).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://test:test@localhost:5432/test",
    JWT_SECRET: "t".repeat(64),
    PAYSTACK_SECRET_KEY: "sk_test_guest_linking_secret",
    PAYSTACK_PUBLIC_KEY: "pk_test_guest_linking_public",
    ARKESEL_API_KEY: "test-arkesel",
    CORS_ORIGINS: "http://localhost:3000",
    WOOCOMMERCE_STORE_URL: "https://example.com",
    CLOUDINARY_CLOUD_NAME: "test",
    CLOUDINARY_API_KEY: "test",
    CLOUDINARY_API_SECRET: "test",
  });
  return {
    userFindUnique: vi.fn(),
    orderFindMany: vi.fn(async () => []),
    orderCount: vi.fn(async () => 0),
    orderFindFirst: vi.fn(async () => null),
  };
});

vi.mock("../../../lib/prisma.js", () => ({
  prisma: {
    user: { findUnique: h.userFindUnique },
    order: { findMany: h.orderFindMany, count: h.orderCount, findFirst: h.orderFindFirst },
  },
}));
vi.mock("../../../lib/email.queue.js", () => ({ dispatchEmailAsync: vi.fn(async () => undefined) }));

const { OrderRepository } = await import("../order.repository.js");
const { OrderService } = await import("../order.service.js");

const UNPROVEN = { id: "user-1", email: "victim@gmail.com", emailVerifiedAt: null };
const PROVEN = { id: "user-1", email: "victim@gmail.com", emailVerifiedAt: new Date("2026-12-01") };

const byEmail = { guestEmail: { equals: "victim@gmail.com", mode: "insensitive" } };

beforeEach(() => vi.clearAllMocks());

describe("attaching a guest checkout to an account", () => {
  it("does not attach it to an account whose email was never proven", async () => {
    h.userFindUnique.mockResolvedValue(UNPROVEN);
    expect(await new OrderService().accountForGuestEmail("victim@gmail.com")).toBeUndefined();
  });

  it("attaches it to an account whose holder proved the email", async () => {
    h.userFindUnique.mockResolvedValue(PROVEN);
    expect(await new OrderService().accountForGuestEmail("victim@gmail.com")).toBe("user-1");
  });

  it("leaves it as a guest order when no account uses the email", async () => {
    h.userFindUnique.mockResolvedValue(null);
    expect(await new OrderService().accountForGuestEmail("someone@gmail.com")).toBeUndefined();
  });
});

describe("listing a customer's orders", () => {
  it("hides guest orders from an account whose email was never proven", async () => {
    h.userFindUnique.mockResolvedValue(UNPROVEN);
    await new OrderRepository().findByUserId("user-1");
    const { where } = h.orderFindMany.mock.calls[0][0] as any;
    expect(where).toEqual({ userId: "user-1" });
  });

  it("includes guest orders placed with the email once it is proven", async () => {
    h.userFindUnique.mockResolvedValue(PROVEN);
    await new OrderRepository().findByUserId("user-1");
    const { where } = h.orderFindMany.mock.calls[0][0] as any;
    expect(where).toEqual({ OR: [{ userId: "user-1" }, byEmail] });
  });
});

describe("opening a single order", () => {
  it("refuses a guest order to an account whose email was never proven", async () => {
    h.userFindUnique.mockResolvedValue(UNPROVEN);
    await new OrderRepository().findByIdOrNumber("ND-7K3Q9X2M4P", "user-1");
    const { where } = h.orderFindFirst.mock.calls[0][0] as any;
    expect(where.AND[1]).toEqual({ userId: "user-1" });
  });

  it("allows a guest order placed with a proven email", async () => {
    h.userFindUnique.mockResolvedValue(PROVEN);
    await new OrderRepository().findByIdOrNumber("ND-7K3Q9X2M4P", "user-1");
    const { where } = h.orderFindFirst.mock.calls[0][0] as any;
    expect(where.AND[1]).toEqual({ OR: [{ userId: "user-1" }, byEmail] });
  });
});
