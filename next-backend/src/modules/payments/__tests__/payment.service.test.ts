/**
 * PaymentService / PayoutService regression tests (no database needed).
 *
 * Webhooks: an event must only be marked processed if its work committed.
 *
 * Previously the ProcessedWebhookEvent row was inserted BEFORE settlement, outside
 * the transaction. If settlement then failed (DB blip, tx timeout), every Paystack
 * retry was skipped as a "duplicate": the customer was charged but the order stayed
 * unpaid, and a failed payout transfer never restored the vendor's funds.
 *
 * No database needed: Prisma is replaced by an in-memory fake whose $transaction
 * only commits recorded events when the callback resolves (rollback on throw).
 */

import crypto from "node:crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  // config/env.ts validates on import; supply a minimal test environment.
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: "postgresql://test:test@localhost:5432/test",
    JWT_SECRET: "t".repeat(64),
    PAYSTACK_SECRET_KEY: "sk_test_webhook_idempotency_secret",
    PAYSTACK_PUBLIC_KEY: "pk_test_webhook_idempotency_public",
    ARKESEL_API_KEY: "test-arkesel",
    CORS_ORIGINS: "http://localhost:3000",
    WOOCOMMERCE_STORE_URL: "https://example.com",
    CLOUDINARY_CLOUD_NAME: "test",
    CLOUDINARY_API_KEY: "test",
    CLOUDINARY_API_SECRET: "test",
  });

  const committedEvents = new Set<string>();

  function makeTx(staged: Set<string>) {
    return {
      processedWebhookEvent: {
        createMany: async ({ data }: { data: Array<{ eventKey: string }> }) => {
          let count = 0;
          for (const row of data) {
            if (committedEvents.has(row.eventKey) || staged.has(row.eventKey)) continue;
            staged.add(row.eventKey);
            count++;
          }
          return { count };
        },
      },
      vendorOrder: { updateMany: async () => ({ count: 1 }) },
      vendorPayout: {
        update: async () => ({}),
        findUnique: async () => ({ amount: 100 }),
      },
    };
  }

  const prisma = {
    // Old code path wrote here directly (outside any transaction).
    processedWebhookEvent: {
      create: async ({ data }: { data: { eventKey: string } }) => {
        if (committedEvents.has(data.eventKey)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        committedEvents.add(data.eventKey);
        return data;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const staged = new Set<string>();
      const result = await fn(makeTx(staged)); // throws → staged rows discarded (rollback)
      for (const key of staged) committedEvents.add(key);
      return result;
    },
  };

  const ledger = {
    entryI_PayoutFailedReversal: vi.fn(),
    entryG_PayoutConfirmed: vi.fn(),
    entryPayoutReversed: vi.fn(),
  };

  return { committedEvents, prisma, ledger };
});

vi.mock("../../../lib/prisma.js", () => ({ prisma: h.prisma }));
vi.mock("../ledger.service.js", () => ({ LedgerService: h.ledger }));
vi.mock("../../../lib/email.queue.js", () => ({ dispatchEmailAsync: vi.fn(async () => undefined) }));
vi.mock("../../../lib/sms.js", () => ({ SmsService: { sendSms: vi.fn(async () => undefined) } }));
vi.mock("../../../lib/whatsapp.js", () => ({
  WhatsAppService: { sendPaymentReceipt: vi.fn(async () => undefined) },
}));

const { PaymentService } = await import("../payment.service.js");
const { PayoutService } = await import("../../payouts/payout.service.js");

const SECRET = process.env.PAYSTACK_SECRET_KEY!;
const transientDbError = () => new Error("Transaction API error: Transaction already closed");

function signedWebhook(payload: unknown) {
  const rawBody = JSON.stringify(payload);
  const signature = crypto.createHmac("sha512", SECRET).update(rawBody).digest("hex");
  return { rawBody, signature, payload, ip: "127.0.0.1" };
}

beforeEach(() => {
  h.committedEvents.clear();
  vi.clearAllMocks();
});

describe("Paystack charge.success webhook", () => {
  const reference = "ND-ND-00042-abcdef0123456789";
  const payload = {
    event: "charge.success",
    data: {
      reference,
      amount: 12500,
      currency: "GHS",
      channel: "mobile_money",
      paid_at: "2026-12-09T10:00:00.000Z",
      metadata: { orderNumber: "ND-00042" },
    },
  };

  function makeRepo() {
    return {
      findPaymentByReference: vi.fn(async () => ({ orderId: "order-1", amount: "125.00" })),
      findOrderById: vi.fn(async () => ({
        id: "order-1",
        number: "ND-00042",
        total: "125.00",
        user: null,
        guestEmail: null,
        shippingAddress: {},
        whatsappOptIn: false,
      })),
      settleSuccessfulPayment: vi.fn(),
    };
  }

  it("processes Paystack's retry after a settlement failure instead of skipping it", async () => {
    const repo = makeRepo();
    repo.settleSuccessfulPayment
      .mockRejectedValueOnce(transientDbError())
      .mockResolvedValueOnce({ applied: true, status: "PLACED", needsManualReview: false });
    const service = new PaymentService(repo as any);

    await expect(service.handleWebhook(signedWebhook(payload))).rejects.toThrow();
    // Nothing committed → the event must not be marked processed.
    expect(h.committedEvents.size).toBe(0);

    const retry = await service.handleWebhook(signedWebhook(payload));
    expect(retry).toEqual({ status: 200, body: { received: true } });
    expect(repo.settleSuccessfulPayment).toHaveBeenCalledTimes(2);
  });

  it("hands the event to settlement so it is recorded inside the transaction", async () => {
    const repo = makeRepo();
    repo.settleSuccessfulPayment.mockResolvedValue({ applied: true, status: "PLACED", needsManualReview: false });
    await new PaymentService(repo as any).handleWebhook(signedWebhook(payload));

    expect(repo.settleSuccessfulPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        reference,
        webhookEvent: expect.objectContaining({
          eventKey: `charge.success:${reference}`,
          eventType: "charge.success",
        }),
      }),
    );
  });

  it("reports a redelivery of an already-settled payment as idempotent", async () => {
    const repo = makeRepo();
    repo.settleSuccessfulPayment.mockResolvedValue({ applied: false, status: "PLACED", needsManualReview: false });
    const outcome = await new PaymentService(repo as any).handleWebhook(signedWebhook(payload));
    expect(outcome).toEqual({ status: 200, body: { received: true, idempotent: true } });
  });
});

describe("Paystack transfer webhooks (vendor payouts)", () => {
  const payout = {
    id: "payout-1",
    vendorId: "vendor-1",
    amount: 100,
    vendor: { phone: null, momoNumber: null, email: null, name: "Test Store" },
  };
  const failedEvent = { event: "transfer.failed" as const, data: { reference: "TRF-001" } };

  function makeService() {
    const repo = { findPayoutByTransferRef: vi.fn(async () => payout) };
    return new PayoutService(repo as any);
  }

  it("retries a failed transfer.failed handler and then applies it exactly once", async () => {
    const service = makeService();
    h.ledger.entryI_PayoutFailedReversal.mockRejectedValueOnce(transientDbError());

    await expect(service.handleTransferWebhook(failedEvent as any)).rejects.toThrow();
    expect(h.committedEvents.size).toBe(0);

    // Paystack retry: must be processed, not skipped.
    expect(await service.handleTransferWebhook(failedEvent as any)).toEqual({
      success: true,
      event: "transfer.failed",
    });
    expect(h.committedEvents.has("transfer.failed:TRF-001")).toBe(true);

    // A further redelivery is a true duplicate: no second ledger reversal.
    expect(await service.handleTransferWebhook(failedEvent as any)).toEqual({ success: true, ignored: true });
    expect(h.ledger.entryI_PayoutFailedReversal).toHaveBeenCalledTimes(2); // 1 failed + 1 applied
  });

  it("does not record events for unknown transfer references", async () => {
    const repo = { findPayoutByTransferRef: vi.fn(async () => null) };
    const outcome = await new PayoutService(repo as any).handleTransferWebhook(failedEvent as any);
    expect(outcome).toEqual({ success: true, ignored: true });
    expect(h.committedEvents.size).toBe(0);
  });

  it("applies transfer.success once and confirms the payout ledger entry", async () => {
    const service = makeService();
    const success = { event: "transfer.success" as const, data: { reference: "TRF-002" } };

    await service.handleTransferWebhook(success as any);
    await service.handleTransferWebhook(success as any);

    expect(h.ledger.entryG_PayoutConfirmed).toHaveBeenCalledTimes(1);
  });
});

describe("Payment initialization response", () => {
  it("never returns the customer's email (anonymous callers can reach this endpoint)", async () => {
    const order = {
      id: "order-9",
      number: "ND-00009",
      total: "50.00",
      status: "PLACED",
      paymentStatus: "PENDING",
      userId: "user-9",
      user: { email: "victim@example.com", name: "Victim", phone: null },
      guestEmail: null,
      payments: [],
    };
    const repo = {
      findOrderByNumber: vi.fn(async () => order),
      createPending: vi.fn(async () => ({})),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({
          status: true,
          data: { authorization_url: "https://checkout.paystack.com/x", access_code: "ac_1" },
        }),
      })),
    );

    try {
      // caller = null → anonymous, exactly what an enumerating attacker would send
      const result = await new PaymentService(repo as any).initialize("ND-00009", {}, null);
      expect(result).not.toHaveProperty("email");
      expect(JSON.stringify(result)).not.toContain("victim@example.com");
      // The email is still sent to Paystack, where it belongs.
      const [, init] = (globalThis.fetch as any).mock.calls[0];
      expect(JSON.parse(init.body).email).toBe("victim@example.com");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
