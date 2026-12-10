/**
 * Order Service — Domain Business Logic for Checkout & Order Management.
 *
 * DESIGN PATTERN: Domain Service (Clean Architecture Use Case Layer)
 * ──────────────────────────────────────────────────────────────────
 * This class owns all checkout business rules:
 * - Cart validation (stock, availability)
 * - Price snapshot calculation using the Money value object
 * - Multi-vendor sub-order splitting via CommissionCalculator
 * - Status transition enforcement (e.g. can't cancel a delivered order)
 *
 * WHAT IF: Two customers buy the last item simultaneously?
 * The `placeOrder` transaction uses `updateMany` with a stock guard
 * (`stockQty >= quantity`). If stock reaches 0 between load and write,
 * the updateMany matches 0 rows. The service treats this as a conflict
 * and raises an UnprocessableError — one buyer wins, one gets a clear error.
 */

import { prisma } from "../../lib/prisma.js";
import { OrderRepository } from "./order.repository.js";
import { isCodOrder } from "./cod.utils.js";
import { Money } from "../../domain/Money.js";
import { CommissionCalculator } from "../../domain/CommissionCalculator.js";
import { logger } from "../../lib/logger.js";
import { EmailService } from "../../lib/email.js";
import { dispatchEmailAsync } from "../../lib/email.queue.js";
import { SmsService } from "../../lib/sms.js";
import { WhatsAppService } from "../../lib/whatsapp.js";
import { LogisticsService } from "../logistics/logistics.service.js";
import { LogisticsRepository } from "../logistics/logistics.repository.js";
import { escrowService } from "./escrow.service.js";
import {
  NotFoundError,
  BadRequestError,
  UnprocessableError,
  ForbiddenError,
  UnauthorizedError,
} from "../../lib/errors.js";
import { Prisma } from "@prisma/client";
import type { OrderStatus, VendorOrderStatus, DeliveryMethod } from "@prisma/client";

// ─── Types ────────────────────────────────────────────────────────────────────

export type CartItem = {
  productId: string;
  quantity: number;
  name?: string;
  price?: number;
  slug?: string;
  image?: string;
};

export type CheckoutInput = {
  userId?: string;
  guestEmail?: string;
  cart: CartItem[];
  shippingAddress: {
    label?: string;
    street: string;
    city: string;
    region: string;
    digitalAddress?: string;
    postcode?: string;
    recipientName?: string;
    recipientPhone?: string;
  };
  addressId?: string;
  deliveryMethod?: DeliveryMethod;
  notes?: string;
  couponId?: string;
  whatsappOptIn?: boolean;
};

// Delivery fee schedule (GHS) — Roadmap: pull from a region-based delivery zone config table
export const DELIVERY_FEES: Record<DeliveryMethod, number> = {
  STANDARD: 25.0,
  EXPRESS: 50.0,
  PICKUP: 0.0,
};

// ─── Allowed status transitions ───────────────────────────────────────────────
// Guards against illegal state jumps (e.g. DELIVERED → PENDING is nonsensical).

export const ALLOWED_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  PLACED:             ["ACCEPTED", "PROCESSING", "CONFIRMED", "DISPATCHED", "SHIPPED", "CANCELLED", "DISPUTED"],
  ACCEPTED:           ["DISPATCHED", "SHIPPED", "DELIVERED_VERIFIED", "DELIVERED", "CANCELLED", "DISPUTED"],
  DISPATCHED:         ["DELIVERED_VERIFIED", "DELIVERED", "CANCELLED", "DISPUTED"],
  DELIVERED_VERIFIED: ["COMPLETED", "DISPUTED"],
  COMPLETED:          ["DISPUTED"],
  CANCELLED:          [],
  DISPUTED:           ["COMPLETED", "CANCELLED"],
  // Legacy status transitions
  PENDING:            ["CONFIRMED", "PROCESSING", "ACCEPTED", "SHIPPED", "DISPATCHED", "CANCELLED", "DISPUTED"],
  CONFIRMED:          ["PROCESSING", "ACCEPTED", "SHIPPED", "DISPATCHED", "CANCELLED", "DISPUTED"],
  PROCESSING:         ["SHIPPED", "DISPATCHED", "DELIVERED", "DELIVERED_VERIFIED", "CANCELLED", "DISPUTED"],
  SHIPPED:            ["DELIVERED", "DELIVERED_VERIFIED", "CANCELLED", "DISPUTED"],
  DELIVERED:          ["COMPLETED", "DISPUTED"],
};

export const ALLOWED_VENDOR_TRANSITIONS: Partial<Record<VendorOrderStatus, VendorOrderStatus[]>> = {
  PENDING:    ["PROCESSING", "CANCELLED"],
  PROCESSING: ["SHIPPED", "CANCELLED"],
  SHIPPED:    ["DELIVERED"],
  DELIVERED:  [],
  CANCELLED:  [],
};

// ─── Order Service ────────────────────────────────────────────────────────────

export class OrderService {
  private readonly logisticsService: LogisticsService;

  constructor(
    private readonly repo: OrderRepository,
    logisticsService?: LogisticsService,
  ) {
    this.logisticsService = logisticsService ?? new LogisticsService(new LogisticsRepository());
  }

  /**
   * The account a guest order placed with this email should be attached to.
   * Only an account whose holder has proven they own the address qualifies.
   * Otherwise anyone could register someone else's email first and collect
   * that person's guest orders. An order left unattached still shows up in the
   * account once its email is proven (see OrderRepository.ownedByUser).
   */
  async accountForGuestEmail(email: string): Promise<string | undefined> {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, emailVerifiedAt: true },
    });
    return user?.emailVerifiedAt ? user.id : undefined;
  }

  /**
   * Checkout — validates cart, snapshots prices, splits by vendor, persists.
   */
  async checkout(input: CheckoutInput) {
    const deliveryMethod = input.deliveryMethod ?? "STANDARD";

    if (!input.cart || input.cart.length === 0) {
      throw new BadRequestError("Cart is empty");
    }

    if (!input.userId && !input.guestEmail) {
      throw new BadRequestError("An email address or signed-in customer account is required for checkout.");
    }

    const cleanGuestEmail = input.guestEmail ? input.guestEmail.toLowerCase().trim() : undefined;
    const finalUserId: string | undefined =
      input.userId ?? (cleanGuestEmail ? await this.accountForGuestEmail(cleanGuestEmail) : undefined);

    // FIX #7: Coupon validation guard
    // Reject unknown or unconfigured coupons so customers are never silently charged full price.
    if (input.couponId) {
      throw new BadRequestError("Invalid or expired coupon code. Discounts could not be applied.");
    }

    // ── Find products in database (by UUID, WooCommerce wcId, or slug) ────────
    const productIdentifiers = input.cart.map((i) => i.productId);
    const products = await this.repo.findProductsForCheckout(productIdentifiers);

    // ── Validate each cart item ──────────────────────────────────────────────
    const enrichedItems = input.cart.map((cartItem) => {
      const product = products.find(
        (p: { id: string; [key: string]: any }) =>
          p.id === cartItem.productId ||
          (p.wcId !== null && String(p.wcId) === String(cartItem.productId)) ||
          p.slug === cartItem.productId,
      );

      if (!product) {
        throw new NotFoundError(`Product ${cartItem.productId}`);
      }

      let isBackorder = false;
      const physicalAvailable = product.stockQty;

      if (product.stockStatus === "OUT_OF_STOCK" || (physicalAvailable !== null && physicalAvailable < cartItem.quantity)) {
        if (!product.allowBackorder) {
          if (product.stockStatus === "OUT_OF_STOCK" || physicalAvailable === 0) {
            throw new UnprocessableError(
              `"${product.name}" is out of stock`,
              { productId: product.id },
            );
          }
          throw new UnprocessableError(
            `Only ${product.stockQty} unit(s) of "${product.name}" available`,
            { productId: product.id, available: product.stockQty },
          );
        }

        // Validate backorder limits
        const requestedBackorder = Math.max(0, cartItem.quantity - (physicalAvailable ?? 0));
        const currentBackorders = product.backorderCount ?? 0;
        if (product.backorderLimit !== null && (currentBackorders + requestedBackorder > product.backorderLimit)) {
          throw new UnprocessableError(
            `Backorder capacity reached for "${product.name}". Remaining backorders allowed: ${Math.max(0, product.backorderLimit - currentBackorders)}`,
            { productId: product.id, backorderLimit: product.backorderLimit, currentBackorders }
          );
        }
        isBackorder = true;
      }

      if (product.vendor && product.vendor.status !== "ACTIVE") {
        throw new UnprocessableError(
          `Vendor store for "${product.name}" is currently inactive`,
        );
      }

      // Snapshot the price at checkout time (use salePrice if active)
      const activePrice = product.salePrice ?? product.price;
      const unitPrice = Money.fromMajor(activePrice);
      const subtotal = unitPrice.multiply(cartItem.quantity);

      return {
        productId: product.id, // always the real UUID primary key
        vendorId: product.vendorId,
        productName: product.name,
        productImage: product.images[0]?.url ?? cartItem.image ?? null,
        unitPrice: unitPrice.toDecimal(),
        quantity: cartItem.quantity,
        subtotal: subtotal.toDecimal(),
        isBackorder,
        // Keep Money instances for aggregation
        _unitPriceMoney: unitPrice,
        _subtotalMoney: subtotal,
        _commissionRatePercent: Number(product.vendor?.commissionRate ?? 10),
      };
    });

    // ── Aggregate totals ────────────────────────────────────────────────────
    const itemsSubtotal = enrichedItems.reduce(
      (acc, item) => acc.add(item._subtotalMoney),
      Money.zero(),
    );

    // Dynamic Geo-Delivery Pricing (Phase 9) with fallback to default fee schedule
    let deliveryFee = Money.fromMajor(DELIVERY_FEES[deliveryMethod]);
    try {
      if (input.shippingAddress?.region) {
        deliveryFee = await this.logisticsService.resolveCheckoutDeliveryFee({
          region: input.shippingAddress.region,
          district: input.shippingAddress.city,
          postalCode: input.shippingAddress.digitalAddress || input.shippingAddress.postcode,
          method: deliveryMethod,
        });
      }
    } catch {
      // Graceful fallback to static DELIVERY_FEES[deliveryMethod]
    }

    const discount = Money.zero(); // Phase 2: apply coupon discount here
    const total = itemsSubtotal.add(deliveryFee).subtract(discount);

    // ── Resolve the owning vendor for merchant-less catalog items ────────────
    // VendorOrder.vendorId is a real UUID foreign key, so items with no merchant are
    // attributed to the flagship "Nextdor Direct" vendor (looked up by slug).
    if (enrichedItems.some((i) => !i.vendorId)) {
      const platformVendorId = await this.repo.findPlatformVendorId();
      if (!platformVendorId) {
        throw new UnprocessableError(
          "The Nextdor Direct store is not configured, so merchant-less items cannot be ordered right now.",
        );
      }
      for (const item of enrichedItems) item.vendorId ??= platformVendorId;
    }

    // ── Build per-vendor breakdown using CommissionCalculator ────────────────
    // Group items by vendorId
    const vendorGroups = new Map<string, typeof enrichedItems>();
    for (const item of enrichedItems) {
      const vid = item.vendorId as string;
      if (!vendorGroups.has(vid)) vendorGroups.set(vid, []);
      vendorGroups.get(vid)!.push(item);
    }

    const vendorBreakdown = Array.from(vendorGroups.entries()).map(
      ([vendorId, items]) => {
        const vendorSubtotal = items.reduce(
          (acc, i) => acc.add(i._subtotalMoney),
          Money.zero(),
        );
        // All items from same vendor share the same commission rate
        const commissionRate = items[0]._commissionRatePercent;
        const calculator = new CommissionCalculator(commissionRate);
        const split = calculator.calculateSplit(vendorSubtotal);

        return {
          vendorId,
          subtotal: split.subtotal.toDecimal(),
          commissionAmount: split.platformFee.toDecimal(),
          vendorEarnings: split.vendorNet.toDecimal(),
        };
      },
    );

    // ── Persist order ──────────────────────────────────────────────────────
    const order = await this.repo.placeOrder({
      userId: finalUserId,
      guestEmail: cleanGuestEmail,
      addressId: input.addressId,
      shippingAddress: input.shippingAddress,
      deliveryMethod,
      notes: input.notes,
      couponId: input.couponId,
      items: enrichedItems,
      vendorBreakdown,
      subtotal: itemsSubtotal.toDecimal(),
      deliveryFee: deliveryFee.toDecimal(),
      discount: discount.toDecimal(),
      total: total.toDecimal(),
      whatsappOptIn: input.whatsappOptIn,
    });

    logger.info(
      { orderId: order.id, number: order.number, userId: finalUserId, total: total.format() },
      "order: checkout completed",
    );

    // Asynchronously dispatch confirmation and vendor notifications (non-blocking)
    this.dispatchOrderPlacedEmails(
      order.number,
      order.total,
      order.subtotal,
      order.deliveryFee,
      enrichedItems,
      input.shippingAddress,
      cleanGuestEmail,
      finalUserId,
      input.whatsappOptIn !== false
    ).catch((err) => {
      logger.warn({ err, orderNumber: order.number }, "Order placed email dispatch error");
    });

    return order;
  }

  /**
   * Returns a paginated list of orders for the authenticated customer.
   */
  async getMyOrders(userId: string, page = 1, limit = 10) {
    return this.repo.findByUserId(userId, page, limit);
  }

  /**
   * Returns full order detail including timeline — for customer or admin.
   * `userId` is required for customer access; omit for admin bypass.
   */
  async getOrderByNumber(number: string, userId?: string) {
    const order = await this.repo.findByNumber(number, userId);

    if (!order) {
      throw new NotFoundError(`Order ${number}`);
    }

    return order;
  }

  /**
   * Public order tracking projection (guests / buyers without an account).
   * Returns ONLY non-sensitive fulfilment data — no street address, phone, email, pricing or internal notes.
   */
  async getPublicTracking(number: string) {
    // Order numbers are uppercase-only, so normalise what the customer typed.
    const normalized = number.trim().toUpperCase();
    const order = await this.repo.findPublicTracking(normalized);
    if (!order) throw new NotFoundError(`Order #${normalized}`);

    const shipping = (order.shippingAddress || {}) as any;

    const isCod = isCodOrder(order.notes);

    const paymentMethod = isCod
      ? "CASH_ON_DELIVERY"
      : order.payments[0]?.method ?? "PAYSTACK";

    return {
      orderNumber: order.number,
      status: order.status,
      paymentStatus: order.paymentStatus,
      paymentMethod,
      isCod,
      total: order.total ? Number(order.total) : undefined,
      deliveryMethod: order.deliveryMethod,
      createdAt: order.createdAt,
      destinationCity: shipping.city ?? "Accra",
      destinationRegion: shipping.region ?? "Greater Accra",
      items: order.items,
      statusHistory: order.statusHistory,
      vendorOrders: order.vendorOrders.map((vo) => ({
        id: vo.id,
        vendorName: vo.vendor.name,
        vendorSlug: vo.vendor.slug,
        vendorLogo: vo.vendor.logoUrl,
        status: vo.status,
      })),
    };
  }

  /**
   * Customer cancellation — only allowed from PENDING or CONFIRMED states.
   *
   * Paid orders cannot be self-cancelled yet: cancelling would release the goods but
   * leave the customer's money with the platform because the automated Paystack
   * refund flow is not live (see roadmap). They are routed to support instead.
   */
  async cancelOrder(number: string, userId: string) {
    const order = await this.repo.findByNumber(number, userId);

    if (!order) throw new NotFoundError(`Order ${number}`);

    if (!["PLACED", "PENDING", "CONFIRMED"].includes(order.status)) {
      throw new UnprocessableError(
        `Cannot cancel an order in ${order.status} status`,
      );
    }

    if (order.paymentStatus === "PAID") {
      throw new UnprocessableError(
        "This order has already been paid. Please contact Nextdor support to cancel it so your refund can be processed.",
      );
    }

    const updated = await this.repo.updateStatus(
      order.id,
      "CANCELLED",
      "Cancelled by customer",
      userId,
      order.status,
    );

    const shipAddr = order.shippingAddress as any;
    this.dispatchStatusUpdateEmail(
      order.number,
      "CANCELLED",
      "Your order has been cancelled upon your request.",
      order.guestEmail || undefined,
      order.userId || undefined,
      shipAddr?.recipientName,
      shipAddr?.recipientPhone,
      order.whatsappOptIn !== false
    ).catch((err) => {
      logger.warn({ err, orderNumber: order.number }, "Order cancellation email dispatch error");
    });

    return updated;
  }

  /**
   * Admin: update master order status with transition validation.
   */
  async updateOrderStatus(
    orderId: string,
    newStatus: OrderStatus,
    note: string | undefined,
    adminId: string,
  ) {
    // FIX #22: Support lookup by either UUID or order number (ND-XXXXX)
    const order = await this.repo.findByIdOrNumber(orderId);

    if (!order) throw new NotFoundError("Order");

    const allowed = ALLOWED_TRANSITIONS[order.status] ?? [];
    if (!allowed.includes(newStatus)) {
      throw new UnprocessableError(
        `Cannot transition order from ${order.status} → ${newStatus}`,
      );
    }

    const updated = await this.repo.updateStatus(order.id, newStatus, note, adminId, order.status);

    // When an Admin marks an order DELIVERED / DELIVERED_VERIFIED, trigger
    // EscrowService.verifyDelivery on all SHIPPED vendor sub-orders so the
    // 48-hour escrow clock and Ledger Entry C are properly initialized.
    if (newStatus === "DELIVERED" || newStatus === "DELIVERED_VERIFIED") {
      const subOrders = await prisma.vendorOrder.findMany({
        where: { orderId: order.id, status: "SHIPPED" },
        select: { id: true },
      });
      for (const vo of subOrders) {
        try {
          await escrowService.verifyDelivery({
            vendorOrderId: vo.id,
            confirmedBy: "DELIVERY_AGENT",
            actorId: adminId,
            isAdmin: true,
          });
        } catch (err) {
          logger.warn({ err, vendorOrderId: vo.id }, "Admin delivery verification escrow trigger warning");
        }
      }
    }

    const shipAddr = order.shippingAddress as any;
    this.dispatchStatusUpdateEmail(
      order.number,
      newStatus,
      note,
      order.guestEmail || undefined,
      order.userId || undefined,
      shipAddr?.recipientName,
      shipAddr?.recipientPhone,
      order.whatsappOptIn !== false
    ).catch((err) => {
      logger.warn({ err, orderNumber: order.number }, "Order status update email dispatch error");
    });

    // Trigger Ghana SMS notifications for key courier milestones
    if (shipAddr?.recipientPhone) {
      if (newStatus === "DISPATCHED") {
        SmsService.sendOrderShipped(shipAddr.recipientPhone, order.number).catch((err) => {
          logger.warn({ err, orderNumber: order.number }, "Order shipped SMS dispatch error");
        });
      } else if (newStatus === "DELIVERED_VERIFIED") {
        SmsService.sendOrderDelivered(shipAddr.recipientPhone, order.number).catch((err) => {
          logger.warn({ err, orderNumber: order.number }, "Order delivered SMS dispatch error");
        });
      }
    }

    return updated;
  }

  /**
   * Admin: list all orders.
   */
  async getAllOrders(opts: {
    page?: number;
    limit?: number;
    status?: OrderStatus;
    userId?: string;
  }) {
    return this.repo.findAll(opts);
  }

  /**
   * Vendor: list their sub-orders (VendorOrders).
   */
  async getVendorOrders(vendorId: string, page = 1, limit = 20) {
    return this.repo.findVendorOrders(vendorId, page, limit);
  }

  /**
   * Vendor: update the fulfillment status of their VendorOrder.
   * Enforces: (1) ownership check, (2) allowed transition guard.
   */
  async updateVendorOrderStatus(
    vendorOrderId: string,
    newStatus: VendorOrderStatus,
    requestingVendorId: string,
  ) {
    const vendorOrder = await this.repo.findVendorOrderById(vendorOrderId);

    if (!vendorOrder) throw new NotFoundError("VendorOrder");

    if (vendorOrder.vendorId !== requestingVendorId) {
      throw new ForbiddenError("You can only update your own vendor orders");
    }

    const allowed = ALLOWED_VENDOR_TRANSITIONS[vendorOrder.status] ?? [];
    if (!allowed.includes(newStatus)) {
      throw new UnprocessableError(
        `Cannot transition vendor order from ${vendorOrder.status} → ${newStatus}`,
      );
    }

    return this.repo.updateVendorOrderStatus(vendorOrderId, newStatus);
  }

  // ─── Private Email Dispatch Helpers ─────────────────────────────────────────

  private async dispatchOrderPlacedEmails(
    orderNumber: string,
    total: any,
    subtotal: any,
    deliveryFee: any,
    items: Array<{
      productName: string;
      quantity: number;
      unitPrice: any;
      subtotal: any;
      vendorId?: string | null;
      productImage?: string | null;
    }>,
    shippingAddress: {
      recipientName?: string;
      recipientPhone?: string;
      street: string;
      city: string;
      region: string;
    },
    guestEmail?: string,
    userId?: string,
    whatsappOptIn = true
  ): Promise<void> {
    try {
      let customerEmail = guestEmail;
      let customerName = shippingAddress?.recipientName || "Valued Customer";
      let customerPhone = shippingAddress?.recipientPhone;

      if (userId) {
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (user) {
          customerEmail = user.email || customerEmail;
          customerName = user.name || customerName;
          customerPhone = customerPhone || user.phone || undefined;
        }
      }

      // 1. Dispatch confirmation to customer/guest via resilient queue
      if (customerEmail) {
        dispatchEmailAsync({
          type: "order_confirmation",
          params: {
            email: customerEmail,
            customerName,
            orderNumber,
            total: Number(total),
            subtotal: Number(subtotal),
            deliveryFee: Number(deliveryFee),
            paymentMethod: "Online Payment / Cash on Delivery",
            shippingAddress,
            items: items.map((i) => ({
              productName: i.productName,
              quantity: i.quantity,
              unitPrice: Number(i.unitPrice),
              subtotal: Number(i.subtotal),
              productImage: i.productImage,
            })),
          },
        }).catch((err) => {
          logger.warn({ err, orderNumber }, "Queue order confirmation email error");
        });
      }

      // 1b. Dispatch SMS acknowledgement if recipient phone number is provided.
      if (shippingAddress?.recipientPhone) {
        SmsService.sendOrderReceived(shippingAddress.recipientPhone, orderNumber, Number(total)).catch((err) => {
          logger.warn({ err, orderNumber }, "Failed to dispatch order received SMS");
        });
      }

      // 1c. Dispatch instant WhatsApp order acknowledgement to customer
      if (whatsappOptIn && customerPhone) {
        WhatsAppService.sendOrderReceived(
          customerPhone,
          {
            orderNumber,
            total: Number(total),
            customerName,
            itemCount: items.reduce((acc, i) => acc + (i.quantity || 1), 0),
          },
          customerEmail
            ? {
                email: customerEmail,
                shippingAddress,
                items: items.map((i) => ({
                  productName: i.productName,
                  quantity: i.quantity,
                  unitPrice: Number(i.unitPrice),
                  subtotal: Number(i.subtotal),
                  productImage: i.productImage || undefined,
                })),
              }
            : undefined
        ).catch((waErr) => {
          logger.warn({ waErr, orderNumber }, "Failed to dispatch WhatsApp order confirmation");
        });
      }

      // 2. Group items by vendor and dispatch merchant notifications via resilient queue + WhatsApp
      const vendorItemsMap = new Map<string, typeof items>();
      for (const item of items) {
        if (item.vendorId) {
          if (!vendorItemsMap.has(item.vendorId)) vendorItemsMap.set(item.vendorId, []);
          vendorItemsMap.get(item.vendorId)!.push(item);
        }
      }

      for (const [vendorId, vItems] of vendorItemsMap.entries()) {
        try {
          const vendor = await prisma.vendor.findUnique({
            where: { id: vendorId },
            include: { owner: true },
          });

          const vendorEmail = vendor?.email || vendor?.owner?.email;
          const storeName = vendor?.name || "Nextdor Vendor";
          const vendorPhone = vendor?.whatsappPhone || vendor?.phone || vendor?.owner?.phone;

          if (vendorEmail) {
            dispatchEmailAsync({
              type: "vendor_new_order",
              params: {
                vendorEmail,
                storeName,
                orderNumber,
                destinationCity: `${shippingAddress.city}, ${shippingAddress.region}`,
                items: vItems.map((i) => ({
                  productName: i.productName,
                  quantity: i.quantity,
                  unitPrice: Number(i.unitPrice),
                })),
              },
            }).catch((vErr) => {
              logger.warn({ vErr, vendorId, orderNumber }, "Failed to queue vendor notification");
            });
          }

          // WhatsApp Merchant Alert
          if (vendor?.whatsappOptIn !== false && vendorPhone) {
            const vTotal = vItems.reduce((acc, i) => acc + Number(i.subtotal || 0), 0);
            WhatsAppService.sendVendorNewOrderAlert(
              vendorPhone,
              {
                storeName,
                orderNumber,
                itemCount: vItems.reduce((acc, i) => acc + (i.quantity || 1), 0),
                total: vTotal,
                city: `${shippingAddress.city}, ${shippingAddress.region}`,
              },
              vendorEmail
                ? {
                    email: vendorEmail,
                    items: vItems.map((i) => ({
                      productName: i.productName,
                      quantity: i.quantity,
                      unitPrice: Number(i.unitPrice),
                    })),
                  }
                : undefined
            ).catch((waErr) => {
              logger.warn({ waErr, vendorId, orderNumber }, "Failed to dispatch vendor WhatsApp new order alert");
            });
          }
        } catch (vErr) {
          logger.warn({ vErr, vendorId, orderNumber }, "Failed to prepare vendor notification");
        }
      }
    } catch (err) {
      logger.error({ err, orderNumber }, "Failed to dispatch order placed emails");
    }
  }

  private async dispatchStatusUpdateEmail(
    orderNumber: string,
    status: string,
    note?: string,
    guestEmail?: string,
    userId?: string,
    recipientName?: string,
    phone?: string,
    whatsappOptIn = true
  ): Promise<void> {
    try {
      let customerEmail = guestEmail;
      let customerName = recipientName || "Valued Customer";
      let customerPhone = phone;

      if (userId) {
        const user = await prisma.user.findUnique({ where: { id: userId } });
        if (user) {
          customerEmail = user.email || customerEmail;
          customerName = user.name || customerName;
          customerPhone = customerPhone || user.phone || undefined;
        }
      }

      if (customerEmail) {
        dispatchEmailAsync({
          type: "order_status_update",
          params: {
            email: customerEmail,
            customerName,
            orderNumber,
            status,
            note,
          },
        }).catch((err) => {
          logger.warn({ err, orderNumber }, "Failed to queue status update email");
        });
      }

      if (whatsappOptIn && customerPhone) {
        WhatsAppService.sendOrderStatusUpdate(
          customerPhone,
          {
            orderNumber,
            status,
            customerName,
            note,
          },
          customerEmail ? { email: customerEmail } : undefined
        ).catch((waErr) => {
          logger.warn({ waErr, orderNumber }, "Failed to dispatch WhatsApp status update");
        });
      }
    } catch (err) {
      logger.error({ err, orderNumber }, "Failed to dispatch status update email");
    }
  }

  /**
   * Automatically reclaims stock from abandoned orders (Loophole 2 Fix).
   * Finds orders where:
   *  - status: "PENDING"
   *  - paymentStatus: "UNPAID"
   *  - createdAt < Date.now() - olderThanMinutes
   *  - has no successful payment
   * Cancels them and restocks physical quantities and backorder reservations.
   */
  async reclaimAbandonedOrders(olderThanMinutes = 30): Promise<{ reclaimedCount: number; orderNumbers: string[] }> {
    const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);

    const abandoned = await prisma.order.findMany({
      where: {
        status: "PLACED",
        paymentStatus: "PENDING",
        createdAt: { lte: cutoff },
        payments: {
          none: {
            status: "SUCCESS",
          },
        },
        NOT: [
          { notes: { contains: "payment method: cod", mode: "insensitive" } },
          { notes: { contains: "cash on delivery", mode: "insensitive" } },
          { notes: { contains: "cod", mode: "insensitive" } },
        ],
      },
      select: {
        id: true,
        number: true,
        createdAt: true,
      },
    });

    if (abandoned.length === 0) {
      return { reclaimedCount: 0, orderNumbers: [] };
    }

    const reclaimedNumbers: string[] = [];

    for (const ord of abandoned) {
      try {
        await this.repo.updateStatus(
          ord.id,
          "CANCELLED",
          `Automated: Order cancelled due to checkout inactivity (${olderThanMinutes} min timeout). Inventory returned to stock.`,
          undefined, // createdBy system
          "PLACED",
        );
        reclaimedNumbers.push(ord.number);
      } catch (err) {
        logger.warn({ err, orderId: ord.id, orderNumber: ord.number }, "Failed to reclaim abandoned order");
      }
    }

    if (reclaimedNumbers.length > 0) {
      logger.info(
        { count: reclaimedNumbers.length, orderNumbers: reclaimedNumbers },
        "Automated stock reclamation: cancelled abandoned unpaid orders and restored inventory",
      );
    }

    return {
      reclaimedCount: reclaimedNumbers.length,
      orderNumbers: reclaimedNumbers,
    };
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────
export const orderService = new OrderService(new OrderRepository());
