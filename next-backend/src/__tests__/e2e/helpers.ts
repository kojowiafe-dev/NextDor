/**
 * Shared setup for the e2e suites, so each file creates what it needs instead
 * of relying on data another file happened to leave behind.
 */
import { prisma } from "../../lib/prisma.js";

/**
 * The in-house "Nextdor Direct" store (slug "nextdor") that checkout assigns
 * vendor-less products to. Production gets it from prisma/seed.ts.
 */
export async function ensurePlatformStore(): Promise<string> {
  const existing = await prisma.vendor.findUnique({ where: { slug: "nextdor" }, select: { id: true } });
  if (existing) return existing.id;

  const owner = await prisma.user.upsert({
    where: { email: "platform-admin@nextdor.test" },
    update: {},
    create: {
      email: "platform-admin@nextdor.test",
      name: "E2E Platform Admin",
      role: "SUPER_ADMIN",
      emailVerified: true,
    },
  });
  const vendor = await prisma.vendor.create({
    data: {
      name: "Nextdor Direct",
      slug: "nextdor",
      email: owner.email,
      phone: "+233200000001",
      status: "ACTIVE",
      commissionRate: 0,
      ownerId: owner.id,
    },
  });
  return vendor.id;
}
