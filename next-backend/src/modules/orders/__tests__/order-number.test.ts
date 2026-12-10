import { describe, it, expect, vi } from "vitest";

const findUnique = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/prisma.js", () => ({ prisma: { order: { findUnique } } }));

const { generateOrderNumber, OrderRepository } = await import("../order.repository.js");

describe("order numbers", () => {
  it("are ND- followed by 10 unambiguous uppercase characters", () => {
    for (let i = 0; i < 1000; i++) {
      // Crockford base32: no I, L, O or U
      expect(generateOrderNumber()).toMatch(/^ND-[0-9A-HJKMNP-TV-Z]{10}$/);
    }
  });

  it("are not sequential or repeated", () => {
    const numbers = Array.from({ length: 10_000 }, generateOrderNumber);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers.some((n) => /^ND-\d{5}$/.test(n))).toBe(false);
  });

  it("use the whole alphabet roughly evenly (no modulo bias)", () => {
    const counts = new Map<string, number>();
    for (let i = 0; i < 20_000; i++) {
      for (const ch of generateOrderNumber().slice(3)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    expect(counts.size).toBe(32);
    const expected = (20_000 * 10) / 32; // 6250 per character
    for (const n of counts.values()) {
      expect(Math.abs(n - expected) / expected).toBeLessThan(0.1);
    }
  });

  it("skips a number that is already taken", async () => {
    findUnique.mockResolvedValueOnce({ id: "existing" }).mockResolvedValueOnce(null);
    const repo = new OrderRepository() as any;
    const number = await repo.nextOrderNumber();
    expect(number).toMatch(/^ND-[0-9A-Z]{10}$/);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});
