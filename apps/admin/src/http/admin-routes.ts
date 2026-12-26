import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import type { OrderDraft } from "@platform/checkout";
import type { Principal, RateLimiter } from "@platform/contracts";
import type { Brand, Category, Product } from "@platform/catalog";
import type { Customer } from "@platform/identity";
import type { InventoryItem, ProductStockSummary, WarehouseOutput } from "@platform/inventory";
import {
  derivePaymentStatus,
  isOpenOrder,
  refundedUnitsOf,
  refundTotalsOf,
  type Order,
  type OrderAnnotations,
  type OrderFulfillmentStatus,
  type OrderPaymentStatus,
} from "@platform/orders";
import type { PaymentIntent } from "@platform/payments";
import type {
  BlockedIpService,
  TestEventService,
  TrackingSettingsService,
} from "@platform/tracking";
import type { Paginated } from "@platform/types";
import { logger, UnexpectedError } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { OrderRefundRequestsView } from "../interfaces/order-refund-page.admin-controller";
import type { AdminResponse } from "../interfaces/admin-response";
import type { OrderTimelineView } from "../interfaces/orders.admin-controller";
import {
  factsOfOrder,
  fulfilmentSummaryOf,
  fulfillmentFactsOf,
  linesOfOrder,
  type OrderFulfilmentFacts,
} from "./fulfillment-statuses-of";
import { customerNameOf, customerNamesFor } from "./order-customer-names";
import { toOrderFulfilmentFactsDto, type OrderFulfilmentFactsDto } from "./order-fulfilment-facts";
import {
  ORDER_STATUS_VALUES,
  ORDER_VIEWS,
  listOrdersForView,
  orderAnnotationsFor,
  resolveOrderView,
  tagFilterParam,
} from "./order-views";
import { orderOperationsRoutes } from "./order-operations-routes";
import {
  orderRefundFieldsOf,
  refundDetailsOf,
  unconfirmedRefundOf,
  type OrderRefundFields,
  type UnconfirmedRefundDto,
} from "./order-refund-dto";
import { orderCancelRoutes } from "./order-cancel-routes";
import { orderEditRoutes } from "./order-edit-routes";
import { orderRefundPageRoutes } from "./order-refund-page-routes";
import { completedMinorOf, refundRecordsFor, refundTotalsFor } from "./order-refund-facts";
import { orderAnnotationRoutes } from "./order-annotation-routes";
import { abandonedCheckoutRoutes } from "./abandoned-checkout-routes";
import { draftOrderRoutes } from "./draft-order-routes";
import { toTimelineEntryDto, type TimelineEntryDto } from "./order-timeline-dto";
import { analyticsRoutes } from "./analytics-routes";
import { salesAnalyticsRoutes } from "./sales-analytics-routes";
import { automationRoutes } from "./automation-routes";
import { cartRoutes } from "./cart-routes";
import { collectionsRoutes } from "./collections-routes";
import { checkoutRoutes } from "./checkout-routes";
import { componentsRoutes } from "./components-routes";
import { contentRoutes } from "./content-routes";
import { couponsRoutes } from "./coupons-routes";
import { customer360Routes } from "./customer-360-routes";
import { annotationsOfCustomer, customerRoutes, marketingOf } from "./customer-routes";
import type { SegmentMembersPage } from "../infrastructure/cross-context/customer-segment-query";
import { customerSegmentRoutes } from "./customer-segment-routes";
import {
  adjustInventoryBody,
  receiveStockBody,
  resolveStockTarget,
  toAdjustInput,
  toReceiveInput,
  toTransferInput,
  inventoryReadRoutes,
  transferStockBody,
} from "./inventory-routes";
import { staffRoutes } from "./staff-routes";
import { experienceRoutes } from "./experience-routes";
import { experimentationRoutes } from "./experimentation-routes";
import { featureFlagsRoutes } from "./feature-flags-routes";
import { featureRegistryRoutes } from "./feature-registry-routes";
import { fulfillmentRoutes } from "./fulfillment-routes";
import { refusalForRefundedOrder } from "./refunded-order-guard";
import { licensingRoutes } from "./licensing-routes";
import { localizationRoutes } from "./localization-routes";
import { loyaltyRoutes } from "./loyalty-routes";
import { mediaLibraryRoutes } from "./media-library-routes";
import { adPlatformsRoutes } from "./ad-platforms-routes";
import { blockedIpsRoutes } from "./blocked-ips-routes";
import { publicTrackingSettingsRoutes, trackingSettingsRoutes } from "./tracking-settings-routes";
import { leadsRoutes } from "./leads-routes";
import { onlineStoreRoutes } from "./online-store-routes";
import { paymentsRoutes } from "./payments-routes";
import { paymentsWebhookRoutes } from "./payments-webhook-routes";
import { publicCarrierWebhookRoutes } from "./public-carrier-webhook-routes";
import { platformBillingRoutes } from "./platform-billing-routes";
import { pagesRoutes } from "./pages-routes";
import { notificationsRoutes } from "./notifications-routes";
import { discountsRoutes } from "./discounts-routes";
import { promotionsRoutes } from "./promotions-routes";
import {
  ALL_MEDIA,
  featuredImageOf,
  LIST_MEDIA,
  lineKey,
  loadImages,
  mapProductPage,
  productMedia,
  resolveLineImages,
  variantImageIdOf,
  type ImageDto,
  type ImageIndex,
} from "./product-images";
import { mapPage, publicCatalogRoutes } from "./public-catalog-routes";
import { publicAuthRoutes } from "./public-auth-routes";
import { publicMerchantRoutes } from "./public-merchant-routes";
import { publicStaffAuthRoutes } from "./public-staff-auth-routes";
import { staffAccountRoutes } from "./staff-account-routes";
import { publicCartRoutes } from "./public-cart-routes";
import { publicCheckoutLinkRoutes } from "./public-checkout-link-routes";
import { publicCheckoutRoutes } from "./public-checkout-routes";
import type { CheckoutSnapshotRecorder } from "./public-checkout-tracking";
import { publicAdPlatformsRoutes } from "./public-ad-platforms-routes";
import { publicLeadsRoutes } from "./public-leads-routes";
import { publicTrackingRoutes, type PublicTrackingRouteDeps } from "./public-tracking-routes";
import { publicOnlineStoreRoutes } from "./public-online-store-routes";
import { publicContentRoutes } from "./public-content-routes";
import { publicShippingRoutes } from "./public-shipping-routes";
import { publicLoyaltyRoutes } from "./public-loyalty-routes";
import { publicReviewsRoutes } from "./public-reviews-routes";
import { publicWishlistRoutes } from "./public-wishlist-routes";
import { recommendationsRoutes } from "./recommendations-routes";
import { reportingRoutes } from "./reporting-routes";
import { returnsRoutes } from "./returns-routes";
import { reviewsRoutes } from "./reviews-routes";
import { searchRoutes } from "./search-routes";
import { securityAiGovernanceRoutes } from "./security-ai-governance-routes";
import { securityAuthorizationRoutes } from "./security-authorization-routes";
import { securityIdentityRoutes } from "./security-identity-routes";
import { securityOperationsRoutes } from "./security-operations-routes";
import { securitySecretsRoutes } from "./security-secrets-routes";
import { securitySessionsRoutes } from "./security-sessions-routes";
import { seoRoutes } from "./seo-routes";
import { shippingRoutes } from "./shipping-routes";
import { shippingZonesRoutes } from "./shipping-zones-routes";
import { carrierSettingsRoutes } from "./carrier-settings-routes";
import { carrierShippingRoutes } from "./carrier-shipping-routes";
import { taxesRoutes } from "./taxes-routes";
import { storeBillingRoutes } from "./store-billing-routes";
import { storeDomainsRoutes } from "./store-domains-routes";
import { storeSettingsRoutes } from "./store-settings-routes";
import { checkoutSettingsRoutes } from "./checkout-settings-routes";
import { notificationSettingsRoutes } from "./notification-settings-routes";
import { emailConnectionRoutes } from "./email-connection-routes";
import { pinRoutesToTenant, tenancyRoutes } from "./tenancy-routes";
import { platformMerchantsRoutes } from "./platform-merchants-routes";
import { platformOnlyStrict } from "./platform-only";
import { themeRoutes } from "./theme-routes";
import { wishlistRoutes } from "./wishlist-routes";

const placeOrderBody = z.object({
  customerRef: z.string().min(1),
  currency: z.string().length(3),
  items: z
    .array(
      z.object({
        productId: z.string().min(1),
        name: z.string().min(1),
        unitPriceAmountMinor: z.number().int().positive(),
        quantity: z.number().int().positive(),
      }),
    )
    .min(1),
  shippingAddress: z.object({
    line1: z.string().min(1),
    city: z.string().min(1),
    postalCode: z.string().min(1),
    country: z.string().min(1),
  }),
});

// Plan 2C-1 — Shopify product data. Every field is optional: omitted keeps the current value, null
// clears it, so the admin-web forms (which send only sku/price/currency) keep working untouched.
const variantAttributesBody = {
  compareAtAmountMinor: z.number().int().min(0).nullable().optional(),
  costAmountMinor: z.number().int().min(0).nullable().optional(),
  barcode: z.string().max(64).nullable().optional(),
  weightGrams: z.number().int().min(0).max(1_000_000).nullable().optional(),
  requiresShipping: z.boolean().optional(),
  taxable: z.boolean().optional(),
  // Plan 2B-1 — Shopify "Track quantity" and "Continue selling when out of stock".
  tracksInventory: z.boolean().optional(),
  inventoryPolicy: z.enum(["deny", "continue"]).optional(),
};
const productDetailsBody = {
  description: z.string().max(20_000).nullable().optional(),
  productType: z.string().max(255).nullable().optional(),
  tags: z.array(z.string().max(255)).max(250).optional(),
};

const createProductBody = z.object({
  sku: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  ...productDetailsBody,
  variants: z
    .array(
      z.object({
        sku: z.string().min(1),
        priceAmountMinor: z.number().int().positive(),
        currency: z.string().length(3),
        ...variantAttributesBody,
      }),
    )
    .min(1),
});

const orderIdParams = z.object({ orderId: z.string().min(1) });
/** Optional at both levels: today's web build sends no body at all. */
const orderRefundBody = z.object({ attemptId: z.string().uuid().optional() }).strict().optional();
const listOrdersQuery = z.object({
  first: z.coerce.number().int().min(1).max(100).optional(),
  after: z.string().min(1).optional(),
  status: z.enum(ORDER_STATUS_VALUES).optional(),
  search: z.string().min(1).optional(),
  /** Plan 3D: only the open orders still waiting to be fulfilled (the Home card links here). */
  fulfillment: z.enum(["unfulfilled"]).optional(),
  /** Order operations Part 1: Shopify's tab (all/unfulfilled/unpaid/open/archived); wins over `fulfillment`. */
  view: z.enum(ORDER_VIEWS).optional(),
  /** Order operations Part 2: only orders carrying every tag given (`?tag=a&tag=b`, case-insensitive). */
  tag: tagFilterParam().optional(),
  /** Wave 3b-1a: the screen's payment filter (screen list only; exports do not take it). The Unpaid tab owns `pending` and wins. */
  paymentStatus: z.enum(["partially_refunded"]).optional(),
});
const customerIdParams = z.object({ customerId: z.string().min(1) });
/** The size of a `GET /customers` page when the caller gives no `first` (the repository's default). */
const DEFAULT_CUSTOMER_PAGE_SIZE = 50;
const listCustomersQuery = z.object({
  first: z.coerce.number().int().min(1).max(100).optional(),
  after: z.string().min(1).optional(),
  search: z.string().min(1).optional(),
  /** Wave 1c: answer from this segment's live members (`default:*` or a custom segment id). */
  segmentId: z.string().min(1).max(100).optional(),
});

/**
 * `Order` (`@platform/orders`) is an `Entity`: `props`/`_id` are only TS-`protected`, erased at
 * runtime, so returning it directly would serialize its internals verbatim over the wire (the
 * exact defect `public-catalog-routes.ts` documents and fixes for the public storefront reads).
 * This route is authenticated, not public, but the same leak applies — so it gets the same
 * explicit, flat, hand-typed DTO rather than a passthrough.
 */
export interface OrderListItemDto {
  readonly id: string;
  readonly orderNumber: string;
  readonly customerRef: string;
  readonly status: string;
  readonly currency: string;
  readonly totalMinor: number;
  readonly createdAt: string;
  /**
   * Plan 3B/3D: the recipient the shopper typed on the shipping address, else the customer's name
   * (a guest's email), else null for a customer Identity does not know.
   */
  readonly customerName: string | null;
  /** Plan 3B: the sum of the line quantities. */
  readonly itemCount: number;
  /** Plan 3B: the shipping method the shopper selected; null on orders placed before it was captured. */
  readonly shippingMethod: string | null;
  /**
   * Plan 3C: the chosen shipping rate's name as the shopper saw it ("Express 1-2 days"); null on an
   * order placed before the name was recorded. `shippingMethod` is the rate's id there, which is not
   * something to show.
   */
  readonly shippingName: string | null;
  /** Plan 3B: Shopify's payment status, derived from the order's history WITH its recorded refunds. */
  readonly paymentStatus: OrderPaymentStatus;
  /**
   * Plan 3B / wave 3b-1b-2: Shopify's fulfillment status, the aggregate of ALL the order's fulfilments
   * against its lines (`partially_fulfilled` when some, not all, units have shipped).
   */
  readonly fulfillmentStatus: OrderFulfillmentStatus;
  /** Units SHIPPED (never allocated); `null` when legacy data makes it unknown. Always sent by the new API. */
  readonly fulfilledUnits: number | null;
  /** Ordered units. Always sent by the new API. */
  readonly totalUnits: number;
  /** Data-quality warning CODES of the quantity accounting (no ids); empty when the facts are exact. */
  readonly fulfillmentWarnings: readonly string[];
  /** Order operations Part 1: when the order was archived (Shopify's badge); null when not. */
  readonly archivedAt: string | null;
  /** Order operations Part 2: the order's tags, sorted (the list's Tags column). */
  readonly tags: readonly string[];
}

function toOrderListItemDto(
  order: Order,
  fulfilment: OrderFulfilmentFacts,
  customerNames: ReadonlyMap<string, string>,
  annotations: OrderAnnotations | undefined,
  refundedMinor: number,
): OrderListItemDto {
  const firstEvent = order.history[0];
  if (firstEvent === undefined) {
    throw new UnexpectedError(`Corrupt order data: order ${order.id.toString()} has no history`);
  }
  return {
    id: order.id.toString(),
    orderNumber: order.orderNumber.value,
    customerRef: order.customerRef,
    status: order.status,
    currency: order.currency,
    totalMinor: order.totalAmount().amountMinor,
    createdAt: firstEvent.occurredAt.toISOString(),
    customerName: customerNameOf(order, customerNames),
    itemCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
    shippingMethod: order.totals?.shippingMethod ?? null,
    shippingName: order.totals?.shippingName ?? null,
    paymentStatus: derivePaymentStatus(order.history, refundTotalsOf(order, refundedMinor)),
    fulfillmentStatus: fulfilment.status,
    ...fulfilmentSummaryOf(fulfilment),
    archivedAt: annotations?.archivedAt?.toISOString() ?? null,
    tags: annotations?.tags ?? [],
  };
}

export interface OrderDetailItemDto {
  readonly id: string;
  readonly productId: string;
  readonly name: string;
  /** Plan 2A: the variant sold; all null on an order placed before variants were tracked. */
  readonly variantRef: string | null;
  readonly sku: string | null;
  readonly variantTitle: string | null;
  readonly unitPriceMinor: number;
  readonly quantity: number;
  /** Wave 3b-2b: units of paid refunds made on the refund page (a return's refund is on the return). */
  readonly refundedQuantity: number;
  /** Units held by a refund nobody has confirmed. */
  readonly refundPendingQuantity: number;
  readonly lineTotalMinor: number;
  /** Plan 2C-3: the variant's picture, else the product's, read now; null once the product is gone. */
  readonly imageUrl: string | null;
}

export interface OrderAddressDto {
  readonly line1: string;
  readonly city: string;
  readonly postalCode: string;
  readonly country: string;
}

/** An order's address as staff see it (Plan 3A): the recipient and phone, and the second line, are null when absent. */
export interface OrderRecipientAddressDto extends OrderAddressDto {
  readonly recipientName: string | null;
  readonly phone: string | null;
  readonly line2: string | null;
  /** Plan 3C: the governorate / region / emirate (ISO 3166-2); null for a country without province data or an older order. */
  readonly province: string | null;
}

export interface OrderTotalsDto {
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly shippingMinor: number;
  readonly discountMinor: number;
  readonly totalMinor: number;
  readonly currency: string;
  /** Plan 3C: true when `taxMinor` is already inside the prices ("Including … in taxes"); false on older orders, whose tax was added. */
  readonly taxIncluded: boolean;
  /** Plan 3C: the shipping rate's name as the shopper saw it; null on older orders. */
  readonly shippingName: string | null;
  /** Phase 2: the free-shipping part of the discounts; 0 on older orders. */
  readonly shippingDiscountMinor: number;
  /** Phase 2: each discount the order was placed with (code null for an automatic one); empty on older orders. */
  readonly discounts: readonly {
    readonly title: string;
    readonly code: string | null;
    readonly discountClass: string;
    readonly amountMinor: number;
  }[];
}

export interface OrderHistoryEntryDto {
  readonly type: string;
  readonly occurredAt: string;
}

/** The full single-order read shape (Order Detail screen) — same DTO discipline as {@link toOrderListItemDto}, extended with everything a detail view needs: line items, both addresses, the totals breakdown, cross-context references, and the full lifecycle history. */
export interface OrderDetailDto {
  readonly id: string;
  readonly orderNumber: string;
  readonly customerRef: string;
  readonly status: string;
  readonly currency: string;
  readonly totalMinor: number;
  readonly createdAt: string;
  readonly items: readonly OrderDetailItemDto[];
  readonly shippingAddress: OrderRecipientAddressDto;
  readonly billingAddress: OrderRecipientAddressDto | null;
  readonly totals: OrderTotalsDto | null;
  readonly checkoutRef: string | null;
  readonly paymentRef: string | null;
  readonly fulfillmentRef: string | null;
  readonly history: readonly OrderHistoryEntryDto[];
  /** Plan 3B: Shopify's payment status, derived from the order's history WITH its recorded refunds. */
  readonly paymentStatus: OrderPaymentStatus;
  /** Plan 3B / wave 3b-1b-2: the aggregate of ALL the order's fulfilments against its lines. */
  readonly fulfillmentStatus: OrderFulfillmentStatus;
  /** Units SHIPPED (never allocated); `null` when legacy data makes it unknown. Always sent by the new API. */
  readonly fulfilledUnits: number | null;
  /** Ordered units. Always sent by the new API. */
  readonly totalUnits: number;
  /** Data-quality warning CODES of the quantity accounting (no ids); empty when the facts are exact. */
  readonly fulfillmentWarnings: readonly string[];
  /**
   * Wave 3b-1b-2: whether this API creates partial fulfilments (`PARTIAL_FULFILLMENT_ENABLED`). A new API
   * always sends the boolean; ABSENCE (an older API) means unsupported — never "zero remaining".
   */
  readonly supportsPartialFulfillment: boolean;
  /** Wave 3b-1b-2: per-line ordered/allocated/shipped/delivered/remaining units, totals, warnings and what is allowed now. */
  readonly fulfillment: OrderFulfilmentFactsDto;
  /** Plan 3B: how the customer pays ("cod", "stripe", …), from the linked payment; null until one is linked. */
  readonly paymentProvider: string | null;
  /** Plan 3B: the shipping method the shopper selected; null on orders placed before it was captured. */
  readonly shippingMethod: string | null;
  /**
   * G-127: whether "Refund" can succeed right now — decided here so the page never mirrors the policy.
   * Kept for old clients; always EQUALS `canRefund`.
   */
  readonly refundable: boolean;
  /** Wave 3b-1a: Σ completed refunds recorded on the order (minor units, order currency); 0 when none. */
  readonly refundedMinor: number;
  /**
   * What can still be refunded: the linked intent's remainder while it is captured|partially_refunded,
   * 0 otherwise; a legacy order with no linked payment (status `paid`) = total - refundedMinor.
   */
  readonly refundableBalanceMinor: number;
  /** Money is left, the payment status is paid|partially_refunded, and no refund is unconfirmed (M6). */
  readonly canRefund: boolean;
  /**
   * Wave 3b-2a: the refund that was sent and is not confirmed, whoever made it. ABSENT when there is none or
   * the payment cannot be read. While present, no other refund of this payment can start.
   */
  readonly unconfirmedRefund?: OrderRefundFields["unconfirmedRefund"];
  /** Every recorded refund, oldest first; the Payments refund id is deliberately not exposed. */
  readonly refunds: OrderRefundFields["refunds"];
  /** Order operations Part 1: when the order was archived; null when not. */
  readonly archivedAt: string | null;
  /** Order operations Part 2: the staff note; null = "No notes". */
  readonly note: string | null;
  /** Order operations Part 2: the order's tags, sorted. */
  readonly tags: readonly string[];
  /** Order operations Part 2: staff comments and activity, newest first (latest 200). */
  readonly timelineEntries: readonly TimelineEntryDto[];
}

/**
 * Security console reads that take no tenant: they report the PROCESS-wide security telemetry (login
 * and access counters, the risk-band distribution) summed over every tenant the API serves, so they
 * are platform-operator reads and are pinned with the platform console under TENANT_MODE=multi.
 */
const PROCESS_WIDE_SECURITY_READS: ReadonlySet<string> = new Set([
  "/security/console/analytics",
  "/security/console/risk-explorer",
]);

/** Intent statuses whose remainder can still be refunded (round 0 #20). */
const REFUNDABLE_INTENT_STATUSES: ReadonlySet<string> = new Set(["captured", "partially_refunded"]);

function toOrderRecipientAddressDto(address: Order["shippingAddress"]): OrderRecipientAddressDto {
  return {
    recipientName: address.recipientName ?? null,
    phone: address.phone ?? null,
    line1: address.line1,
    line2: address.line2 ?? null,
    city: address.city,
    postalCode: address.postalCode,
    country: address.country,
    province: address.province ?? null,
  };
}

function toOrderDetailDto(
  order: Order,
  fulfilment: OrderFulfilmentFacts,
  paymentProvider: string | null,
  refundFacts: OrderRefundFields,
  refundRequests: OrderRefundRequestsView["requests"],
  lineImages: ReadonlyMap<string, ImageDto | null>,
  annotations: OrderAnnotations | undefined,
  timelineEntries: readonly TimelineEntryDto[],
  partialEnabled: boolean,
): OrderDetailDto {
  const firstEvent = order.history[0];
  if (firstEvent === undefined) {
    throw new UnexpectedError(`Corrupt order data: order ${order.id.toString()} has no history`);
  }
  const totals = order.totals;
  const billingAddress = order.billingAddress;
  const refunded = refundedUnitsOf(refundRequests, ["done"]);
  const pending = refundedUnitsOf(refundRequests, ["open"]);
  const unitsIn = (units: typeof refunded, itemId: string): number => {
    const { unfulfilled = 0, fulfilled = 0 } = units.get(itemId) ?? {};
    return unfulfilled + fulfilled;
  };
  return {
    id: order.id.toString(),
    orderNumber: order.orderNumber.value,
    customerRef: order.customerRef,
    status: order.status,
    currency: order.currency,
    totalMinor: order.totalAmount().amountMinor,
    createdAt: firstEvent.occurredAt.toISOString(),
    items: order.items.map((item) => ({
      id: item.id.toString(),
      productId: item.snapshot.productId,
      name: item.snapshot.name,
      variantRef: item.snapshot.variantRef ?? null,
      sku: item.snapshot.sku ?? null,
      variantTitle: item.snapshot.variantTitle ?? null,
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      quantity: item.quantity,
      refundedQuantity: unitsIn(refunded, item.id.toString()),
      refundPendingQuantity: unitsIn(pending, item.id.toString()),
      lineTotalMinor: item.lineTotal.amountMinor,
      imageUrl:
        lineImages.get(lineKey(item.snapshot.productId, item.snapshot.variantRef ?? null))?.url ??
        null,
    })),
    shippingAddress: toOrderRecipientAddressDto(order.shippingAddress),
    billingAddress:
      billingAddress === undefined ? null : toOrderRecipientAddressDto(billingAddress),
    totals:
      totals === undefined
        ? null
        : {
            subtotalMinor: totals.subtotalMinor,
            taxMinor: totals.taxMinor,
            shippingMinor: totals.shippingMinor,
            discountMinor: totals.discountMinor,
            totalMinor: totals.totalMinor,
            currency: totals.currency,
            taxIncluded: totals.taxIncluded,
            shippingName: totals.shippingName ?? null,
            shippingDiscountMinor: totals.shippingDiscountMinor,
            discounts: totals.discounts.map((d) => ({
              title: d.title,
              code: d.code ?? null,
              discountClass: d.discountClass,
              amountMinor: d.amountMinor,
            })),
          },
    checkoutRef: order.checkoutRef ?? null,
    paymentRef: order.paymentRef ?? null,
    fulfillmentRef: order.fulfillmentRef ?? null,
    history: order.history.map((entry) => ({
      type: entry.type,
      occurredAt: entry.occurredAt.toISOString(),
    })),
    paymentStatus: refundFacts.paymentStatus,
    fulfillmentStatus: fulfilment.status,
    ...fulfilmentSummaryOf(fulfilment),
    supportsPartialFulfillment: partialEnabled,
    fulfillment: toOrderFulfilmentFactsDto(fulfilment, {
      orderOpen: isOpenOrder(order.history),
      partialEnabled,
    }),
    paymentProvider,
    shippingMethod: order.totals?.shippingMethod ?? null,
    refundable: refundFacts.canRefund,
    refundedMinor: refundFacts.refundedMinor,
    refundableBalanceMinor: refundFacts.refundableBalanceMinor,
    canRefund: refundFacts.canRefund,
    ...(refundFacts.unconfirmedRefund === undefined
      ? {}
      : { unconfirmedRefund: refundFacts.unconfirmedRefund }),
    refunds: refundFacts.refunds,
    archivedAt: annotations?.archivedAt?.toISOString() ?? null,
    note: annotations?.note ?? null,
    tags: annotations?.tags ?? [],
    timelineEntries,
  };
}

/**
 * `Customer` (`@platform/identity`) is an `Entity` — same DTO discipline as {@link toOrderListItemDto}.
 */
export interface CustomerConsentDto {
  readonly scope: string;
  readonly granted: boolean;
  readonly occurredAt: string;
}

export interface CustomerDetailDto {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly addresses: readonly OrderAddressDto[];
  /** Full append-only consent log, occurrence order — current state per scope is the latest record. */
  readonly consents: readonly CustomerConsentDto[];
  readonly phone: string | null;
  readonly language: "en" | "ar" | null;
  readonly isGuest: boolean;
  /** Staff note and tags live outside the aggregate (Identity's annotation repository). */
  readonly note: string | null;
  readonly tags: readonly string[];
  /** Current staff-asserted marketing state, derived from the latest consent record per scope. */
  readonly marketing: { readonly email: boolean; readonly sms: boolean };
}

function toCustomerDetailDto(
  customer: Customer,
  annotations: { readonly note: string | null; readonly tags: readonly string[] },
): CustomerDetailDto {
  return {
    id: customer.id.toString(),
    name: customer.name,
    email: customer.email.value,
    phone: customer.phone,
    language: customer.language,
    isGuest: customer.isGuest,
    note: annotations.note,
    tags: annotations.tags,
    marketing: marketingOf(customer),
    addresses: customer.addresses.map((address) => ({
      line1: address.line1,
      city: address.city,
      postalCode: address.postalCode,
      country: address.country,
    })),
    consents: customer.consents.map((consent) => ({
      scope: consent.scope.value,
      granted: consent.granted,
      occurredAt: consent.occurredAt.toISOString(),
    })),
  };
}

/** Flat row shape for the Customers list screen — no addresses/consents, just enough to search and navigate to detail. */
export interface CustomerListItemDto {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

function toCustomerListItemDto(customer: Customer): CustomerListItemDto {
  return { id: customer.id.toString(), name: customer.name, email: customer.email.value };
}

/**
 * Phase A.1 security fix (F-02): this used to accept a fully caller-supplied `totals` object and
 * pass it straight through to `Order.totalAmount()` — a forged `totalMinor` became the order's
 * captured amount, with nothing re-deriving it from Checkout. The fix drops `totals` from the
 * accepted shape entirely; the handler re-derives it from Checkout's own `generateOrderDraft()`
 * (the existing, already-wired snapshot Checkout assembles specifically to hand off to Orders —
 * `checkout-handoff.use-cases.ts`), keyed by the caller-supplied `checkoutRef` identifier only.
 */
const createOrderFromCheckoutBody = z
  .object({
    checkoutRef: z.string().min(1),
    customerRef: z.string().min(1),
    currency: z.string().length(3),
    items: z
      .array(
        z.object({
          productId: z.string().min(1),
          name: z.string().min(1),
          unitPriceAmountMinor: z.number().int().min(0),
          quantity: z.number().int().positive(),
        }),
      )
      .min(1),
    billingAddress: z.object({
      line1: z.string().min(1),
      city: z.string().min(1),
      postalCode: z.string().min(1),
      country: z.string().min(1),
    }),
    shippingAddress: z.object({
      line1: z.string().min(1),
      city: z.string().min(1),
      postalCode: z.string().min(1),
      country: z.string().min(1),
    }),
  })
  .strict();
// Payment completion is never caller-asserted here (Sprint A1) — only via the dedicated /mark-paid
// action, which flows through the one authoritative `Order.completePayment` path.
const PAYMENT_COMPLETION_STATUSES = new Set(["paid", "payment_received"]);
const advanceOrderBody = z
  .object({ toStatus: z.string().min(1) })
  .refine((body) => !PAYMENT_COMPLETION_STATUSES.has(body.toStatus), {
    message:
      "Payment completion cannot be asserted via generic transitions — use POST /orders/:orderId/mark-paid",
    path: ["toStatus"],
  });
const markOrderPaidBody = z.object({ paymentRef: z.string().min(1) });

// -- Catalog: Products/Brands/Categories (Commerce Sprint 1, Sprint 4.2, Sprint 7.0) ------------

const productIdParams = z.object({ productId: z.string().min(1) });
const updateProductBody = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  ...productDetailsBody,
});
const schedulePublishProductBody = z.object({ scheduledAt: z.coerce.date() });
const PRODUCT_STATUSES = ["draft", "scheduled", "published", "unlisted", "archived"] as const;
const listProductsQuery = z
  .object({
    first: z.coerce.number().int().min(1).max(100).optional(),
    after: z.string().min(1).optional(),
    query: z.string().min(1).optional(),
    status: z.enum(PRODUCT_STATUSES).optional(),
    brandId: z.string().uuid().optional(),
    productType: z.string().trim().min(1).max(100).optional(),
    tag: z.string().trim().min(1).max(100).optional(),
    sort: z.enum(["created_desc", "created_asc"]).optional(),
  })
  .superRefine((q, ctx) => {
    const explicit =
      q.status !== undefined ||
      q.brandId !== undefined ||
      q.productType !== undefined ||
      q.tag !== undefined ||
      q.sort !== undefined;
    // R9: a cursor must be a product id ONLY on the explicit path; the unsorted default accepts what it always did
    if (explicit && q.after !== undefined && !z.string().uuid().safeParse(q.after).success) {
      ctx.addIssue({ code: "custom", path: ["after"], message: "after must be a product id" });
    }
  });
const variantIdParams = z.object({ productId: z.string().min(1), variantId: z.string().min(1) });
const addVariantBody = z.object({
  sku: z.string().min(1),
  priceAmountMinor: z.number().int().positive(),
  currency: z.string().length(3),
  selection: z.record(z.string()).optional(),
  ...variantAttributesBody,
});
const updateVariantBody = z.object({
  sku: z.string().min(1),
  priceAmountMinor: z.number().int().positive(),
  currency: z.string().length(3),
  // Plan 2C-1: undefined keeps the selection, null clears it.
  selection: z.record(z.string()).nullable().optional(),
  ...variantAttributesBody,
});
const setProductOptionsBody = z.object({
  options: z.array(
    z.object({ name: z.string().min(1), values: z.array(z.string().min(1)).min(1) }),
  ),
});
const setProductSeoBody = z.object({
  title: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
});
const setProductBrandBody = z.object({ brandId: z.string().min(1).nullable() });
const productInventoryParams = z.object({ productId: z.string().min(1) });
const assignCategoriesBody = z.object({ categoryIds: z.array(z.string().min(1)) });
const assetIdParams = z.object({ productId: z.string().min(1), assetId: z.string().min(1) });
const attachMediaBody = z.object({ assetId: z.string().min(1) });
const reorderMediaBody = z.object({ assetIds: z.array(z.string().min(1)) });
const variantImageBody = z.object({ mediaId: z.string().min(1).nullable() });

const createCategoryBody = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  parentId: z.string().min(1).optional(),
});
const categoryIdParams = z.object({ categoryId: z.string().min(1) });
const moveCategoryBody = z.object({ newParentId: z.string().min(1).nullable() });
const listCategoriesQuery = z.object({
  first: z.coerce.number().int().min(1).max(100).optional(),
  after: z.string().min(1).optional(),
});

const brandIdParams = z.object({ brandId: z.string().min(1) });
const createBrandBody = z.object({ name: z.string().min(1), slug: z.string().min(1) });
const updateBrandBody = z.object({ name: z.string().min(1) });

// -- Finance (Sprint 3.1, ADR-0024) -------------------------------------------------------------

const createAccountBody = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  type: z.enum(["asset", "liability", "equity", "revenue", "expense"]),
});
const createCostCenterBody = z.object({ code: z.string().min(1), name: z.string().min(1) });
const createExpenseCategoryBody = z.object({
  name: z.string().min(1),
  costCenterRef: z.string().min(1).optional(),
});
const defineTaxProfileBody = z.object({
  jurisdiction: z.string().min(1),
  basisPointsPerRate: z.array(z.number().int().min(0).max(10_000)),
});
const setProductCostBody = z.object({
  productRef: z.string().min(1),
  currency: z.string().length(3),
  components: z.array(
    z.object({
      type: z.enum(["unit_cost", "freight", "duty", "handling", "other"]),
      amountMinor: z.number().int().min(0),
    }),
  ),
  effectiveAt: z.coerce.date(),
});
const openFiscalPeriodBody = z.object({ startDate: z.coerce.date(), endDate: z.coerce.date() });
const fiscalPeriodIdParams = z.object({ periodId: z.string().min(1) });
const setExchangeRateBody = z.object({
  baseCurrency: z.string().length(3),
  quoteCurrency: z.string().length(3),
  rate: z.number().positive(),
  effectiveAt: z.coerce.date(),
});
const recordExpenseBody = z.object({
  costCenterRef: z.string().min(1),
  categoryRef: z.string().min(1),
  amountMinor: z.number().int().min(0),
  currency: z.string().length(3),
  description: z.string().min(1),
  incurredAt: z.coerce.date(),
});
const createBudgetBody = z.object({
  costCenterRef: z.string().min(1),
  period: z.string().min(1),
  amountMinor: z.number().int().min(0),
  currency: z.string().length(3),
});
const budgetIdParams = z.object({ budgetId: z.string().min(1) });
const reviseBudgetBody = z.object({ amountMinor: z.number().int().min(0) });
const recordManualAdjustmentBody = z.object({
  sourceRef: z.string().min(1),
  debitAccountRef: z.string().min(1),
  creditAccountRef: z.string().min(1),
  amountMinor: z.number().int().min(0),
  currency: z.string().length(3),
  memo: z.string().optional(),
});
const generateForecastBody = z.object({
  figure: z.string().min(1),
  currency: z.string().length(3),
  horizonPeriods: z.number().int().positive(),
});
const periodRangeQuery = z.object({
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  currency: z.string().length(3),
});
const readModelParams = z.object({ model: z.string().min(1), key: z.string().min(1) });
const readModelListParams = z.object({ model: z.string().min(1) });
const readModelQuery = z.object({
  dimension: z.string().min(1).optional(),
  periodKey: z.string().min(1).optional(),
  sort: z.string().min(1).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).optional(),
});

// -- Access: Users/Organizations/Memberships (Sprint 4.1, Option A) ----------------------------

const createUserBody = z.object({
  tenantId: z.string().min(1),
  email: z.string().min(1),
  name: z.string().min(1),
});
const userIdParams = z.object({ userId: z.string().min(1) });
const renameUserBody = z.object({ tenantId: z.string().min(1), name: z.string().min(1) });
const tenantScopedBody = z.object({ tenantId: z.string().min(1) });
const createOrganizationBody = z.object({
  tenantId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
});
const organizationIdParams = z.object({ organizationId: z.string().min(1) });
const addMembershipBody = z.object({
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  organizationId: z.string().min(1),
  roleName: z.string().min(1),
});
const membershipIdParams = z.object({ membershipId: z.string().min(1) });
const changeMembershipRoleBody = z.object({
  tenantId: z.string().min(1),
  roleName: z.string().min(1),
});

// -- Pricing: price lists, prices, tax classes, pricing rules (Sprint 4.4) -----------------------

const createPriceListBody = z.object({ name: z.string().min(1), currency: z.string().length(3) });
const priceListIdParams = z.object({ priceListId: z.string().min(1) });
const createPriceBody = z.object({
  priceListId: z.string().min(1),
  productId: z.string().min(1),
  amountMinor: z.number().int().positive(),
  currency: z.string().length(3),
  compareAtMinor: z.number().int().positive().optional(),
  costMinor: z.number().int().min(0).optional(),
  effectiveFrom: z.string().datetime().optional(),
  effectiveTo: z.string().datetime().optional(),
  taxClassRef: z.string().min(1).optional(),
});
const priceIdParams = z.object({ priceId: z.string().min(1) });
const changePriceBody = z.object({
  amountMinor: z.number().int().positive(),
  currency: z.string().length(3),
  compareAtMinor: z.number().int().positive().optional(),
  costMinor: z.number().int().min(0).optional(),
});
const createTaxClassBody = z.object({ code: z.string().min(1), name: z.string().min(1) });
const createPricingRuleBody = z.object({
  type: z.enum(["percentage", "fixed_amount"]),
  value: z.number(),
  priority: z.number().int(),
});

// -- Inventory: stock + warehouse registry (Sprint 4.3) -----------------------------------------

// receive / adjust / transfer bodies live in `./inventory-routes` (strict, reason + note, XOR quantity).
const reserveStockBody = z.object({
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  warehouseId: z.string().min(1),
  quantity: z.number().int().positive(),
  reference: z.string().min(1),
});
const releaseReservationBody = z.object({
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  warehouseId: z.string().min(1),
  reservationId: z.string().min(1),
});
const commitReservationBody = z.object({
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  warehouseId: z.string().min(1),
  reservationId: z.string().min(1),
});
const listWarehousesQuery = z.object({
  first: z.coerce.number().int().min(1).max(100).optional(),
  after: z.string().min(1).optional(),
});
const registerWarehouseBody = z.object({ code: z.string().min(1), name: z.string().min(1) });
const warehouseIdParams = z.object({ warehouseId: z.string().min(1) });

/**
 * `Product` (`@platform/catalog`) is an `Entity` — same DTO discipline as {@link toOrderListItemDto}.
 * `admin.products.listProducts`/`getProduct` used to return the raw aggregate's `props` verbatim
 * (Catalog's presenter has no DTO mapping, unlike Orders/Customers/PaymentIntent); these mappers
 * close that gap for the admin Products screen (Phase A.30) without touching Catalog itself.
 */
export interface ProductVariantDto {
  readonly id: string;
  readonly sku: string;
  readonly priceAmountMinor: number;
  readonly currency: string;
  readonly selection: Readonly<Record<string, string>> | null;
  readonly compareAtAmountMinor: number | null;
  /** Staff-only: the public DTO never carries cost, barcode or weight. */
  readonly costAmountMinor: number | null;
  readonly barcode: string | null;
  readonly weightGrams: number | null;
  readonly requiresShipping: boolean;
  readonly taxable: boolean;
  /** Plan 2B-1: Shopify "Track quantity". */
  readonly tracksInventory: boolean;
  /** Plan 2B-1: Shopify "Continue selling when out of stock". */
  readonly inventoryPolicy: "deny" | "continue";
  /** Plan 2C-3: the media shown for this variant (one of the product's own); null when unset or gone. */
  readonly imageId: string | null;
}

export interface ProductOptionDto {
  readonly name: string;
  readonly values: readonly string[];
}

export interface ProductListItemDto {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly variantCount: number;
  readonly priceAmountMinor: number | null;
  readonly currency: string | null;
  /** Plan 2C-3: the first picture, for the list thumbnail; null when the product has none. */
  readonly featuredImage: ImageDto | null;
  readonly brandId: string | null;
  readonly productType: string | null;
  readonly tags: readonly string[];
  /** `null` (with `stockAvailable`) when the principal lacks `inventory:read` — never 0. */
  readonly trackedVariantCount: number | null;
  /** Σ available over active locations of the tracked variants; `null` when none is tracked or redacted. */
  readonly stockAvailable: number | null;
}

export interface ProductDetailDto {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly description: string | null;
  readonly productType: string | null;
  readonly tags: readonly string[];
  readonly scheduledAt: string | null;
  readonly brandId: string | null;
  readonly categoryIds: readonly string[];
  readonly options: readonly ProductOptionDto[];
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly variants: readonly ProductVariantDto[];
  readonly mediaAssetIds: readonly string[];
  /** Plan 2C-3: the pictures in the merchant's order (first = featured), with url, alt and size. */
  readonly media: readonly ImageDto[];
}

function toProductListItemDto(
  product: Product,
  images: ImageIndex,
  stock: ProductStockSummary | null,
): ProductListItemDto {
  const firstVariant = product.variants[0];
  return {
    id: product.id.toString(),
    sku: product.sku.value,
    name: product.name,
    slug: product.slug.value,
    status: product.status.value,
    variantCount: product.variants.length,
    priceAmountMinor: firstVariant?.price.amountMinor ?? null,
    currency: firstVariant?.price.currency ?? null,
    featuredImage: featuredImageOf(product, images),
    brandId: product.brand?.brandId ?? null,
    productType: product.details.productType,
    tags: [...product.details.tags],
    trackedVariantCount: stock?.trackedVariantCount ?? null,
    stockAvailable: stock?.stockAvailable ?? null,
  };
}

/**
 * ONE guarded, batched stock read for the page (never per product). A principal without `inventory:read`, or any
 * failure of the read, leaves the stock fields `null` on every row — the list itself must not fail, and a missing
 * figure is never shown as 0.
 */
async function summarizePageStock(
  admin: Pick<WiredAdmin, "inventory">,
  principal: Principal,
  tenantId: string,
  products: readonly Product[],
): Promise<ReadonlyMap<string, ProductStockSummary>> {
  if (products.length === 0) return new Map();
  try {
    const outcome = await admin.inventory.summarizeStock(principal, {
      tenantId,
      products: products.map((product) => ({
        productId: product.id.toString(),
        variants: product.variants.map((variant) => ({
          id: variant.id.toString(),
          tracksInventory: variant.attributes.tracksInventory,
        })),
      })),
    });
    if (outcome.kind === "redacted") return new Map();
    return new Map(outcome.summaries.map((summary) => [summary.productId, summary]));
  } catch (error) {
    logger.warn("products list stock summary unavailable", {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Map();
  }
}

function toProductDetailDto(product: Product, images: ImageIndex): ProductDetailDto {
  return {
    id: product.id.toString(),
    sku: product.sku.value,
    name: product.name,
    slug: product.slug.value,
    status: product.status.value,
    description: product.details.description,
    productType: product.details.productType,
    tags: [...product.details.tags],
    scheduledAt: product.scheduledAt?.toISOString() ?? null,
    brandId: product.brand?.brandId ?? null,
    categoryIds: product.categories.map((category) => category.categoryId),
    options: product.options.map((option) => ({ name: option.name, values: option.values })),
    seoTitle: product.seo?.title ?? null,
    seoDescription: product.seo?.description ?? null,
    variants: product.variants.map((variant) => ({
      id: variant.id.toString(),
      sku: variant.sku.value,
      priceAmountMinor: variant.price.amountMinor,
      currency: variant.price.currency,
      selection: variant.selection?.values ?? null,
      compareAtAmountMinor: variant.attributes.compareAtPrice?.amountMinor ?? null,
      costAmountMinor: variant.attributes.cost?.amountMinor ?? null,
      barcode: variant.attributes.barcode,
      weightGrams: variant.attributes.weightGrams,
      requiresShipping: variant.attributes.requiresShipping,
      taxable: variant.attributes.taxable,
      tracksInventory: variant.attributes.tracksInventory,
      inventoryPolicy: variant.attributes.inventoryPolicy,
      imageId: variantImageIdOf(variant, images),
    })),
    mediaAssetIds: product.media.map((media) => media.assetId),
    media: productMedia(product, images),
  };
}

/**
 * Admin projection of a product's stock — one row per warehouse (Phase A.30: Inventory had no
 * "stock by product" query at all; `InventoryItemRepository.findByProduct` closed that gap). The
 * live `reservations` set is withheld, same discipline as the public inventory DTO.
 */
export interface ProductInventoryRowDto {
  readonly warehouseId: string;
  /** Plan 2B-1: the variant this stock belongs to; null on a legacy product-level row. */
  readonly variantId: string | null;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

function toProductInventoryRowDto(item: InventoryItem): ProductInventoryRowDto {
  return {
    warehouseId: item.warehouseId.value,
    variantId: item.variantRef,
    onHand: item.stockLevel.onHand,
    reserved: item.stockLevel.reserved,
    available: item.stockLevel.available,
  };
}

export interface CategoryDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly parentId: string | null;
}

export interface BrandDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

function toCategoryDto(category: Category): CategoryDto {
  return {
    id: category.id.toString(),
    name: category.name,
    slug: category.slug.value,
    parentId: category.parentId,
  };
}

function toBrandDto(brand: Brand): BrandDto {
  return {
    id: brand.id.toString(),
    name: brand.name,
    slug: brand.slug.value,
  };
}

/**
 * The v1 admin HTTP surface (Sprint 2.6): pure delegation to the existing admin facade
 * controllers — zod validates the boundary, the facade authorizes + audits (AdminGuard), the
 * contexts own all behavior and presentation. Zero business logic here, by construction.
 * NOTE: `PlaceOrder` remains an internal/admin operation — the storefront tier must never map
 * price-bearing inputs directly (doc 22 / hardening P0-4 rule).
 */
export function adminRoutes(
  admin: WiredAdmin,
  options: {
    readonly tenancyPinnedTo?: string;
    readonly rateLimiter?: RateLimiter;
    /** Set only under TENANT_MODE=multi; without it merchant sign-up answers 503. */
    readonly platformTenantId?: string;
    readonly onTenantLifecycleChange?: (tenantId: string) => void;
    /** Tracking P1-D3: the storefront-signed capture route. Absent ⇒ the route is not mounted. */
    readonly trackingEdge?: PublicTrackingRouteDeps;
    /** Tracking P1-D9: Settings → Tracking → excluded IP addresses. Absent ⇒ the routes are not mounted. */
    readonly trackingBlockedIps?: BlockedIpService;
    /** Tracking P2-D1: Settings → Tracking → consent policy and cookie notice. Absent ⇒ the routes are not mounted. */
    readonly trackingSettings?: TrackingSettingsService;
    /** Tracking P2-D11: sends one synthetic purchase to an ad platform. Absent ⇒ the route answers 503 NOT_CONFIGURED. */
    readonly adPlatformTestEvents?: TestEventService;
    /** Tracking P2-D8: keeps the attribution snapshot of a checkout. Absent ⇒ the `tracking` object is ignored. */
    readonly trackingAttributionSnapshots?: CheckoutSnapshotRecorder;
  } = {},
): readonly RouteDefinition[] {
  // Under TENANT_MODE=multi a merchant's own owner holds `admin` (`*:*` in the role table), so a
  // permission check alone cannot keep platform-wide reads away from merchants: those routes are
  // pinned to the platform-operator tenant exactly like the tenancy family (ADR-0014 point 8f).
  const pinned = options.tenancyPinnedTo;
  const platformOperatorOnly = (routes: readonly RouteDefinition[]): readonly RouteDefinition[] =>
    pinned === undefined ? routes : pinRoutesToTenant(routes, pinned);
  const pinProcessWideReads = (routes: readonly RouteDefinition[]): readonly RouteDefinition[] =>
    routes.flatMap((route) =>
      PROCESS_WIDE_SECURITY_READS.has(route.path) ? platformOperatorOnly([route]) : [route],
    );
  // Every platform-staff route is strictly pinned, including in single mode.
  const platformRoutes = (): readonly RouteDefinition[] =>
    platformOnlyStrict([...platformMerchantsRoutes(admin)], pinned);
  return [
    defineRoute({
      method: "POST",
      path: "/products",
      version: 1,
      permission: "products:create",
      idempotent: true,
      summary: "Create a product",
      schema: { body: createProductBody },
      // ADR-0014: CreateProductInput now requires tenantId — same source as every other product route.
      handle: ({ body, context }) =>
        admin.products.createProduct(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "GET",
      path: "/products",
      version: 1,
      permission: "products:read",
      summary: "List/search products (cursor-paginated)",
      schema: { querystring: listProductsQuery },
      // ADR-0014: ListProductsInput now requires tenantId — sourced from the already-verified
      // context.tenantId (packages/http's tenant-resolution chain), never from the query string.
      handle: async ({ query, context }) => {
        const response = await admin.products.listProducts(context.principal, {
          ...query,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) return response;
        const stock = await summarizePageStock(
          admin,
          context.principal,
          context.tenantId,
          (response.body as Paginated<Product>).items,
        );
        return mapProductPage(
          admin,
          context.tenantId,
          response,
          { perProduct: LIST_MEDIA, variants: false },
          (product, images) =>
            toProductListItemDto(product, images, stock.get(product.id.toString()) ?? null),
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/products/:productId",
      version: 1,
      permission: "products:read",
      summary: "Get a product",
      schema: { params: productIdParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        // ADR-0014: GetProductInput now requires tenantId — same source as above.
        const response = await admin.products.getProduct(context.principal, {
          ...params,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) {
          return response;
        }
        const product = response.body as Product;
        const images = await loadImages(admin, context.tenantId, [product], {
          perProduct: ALL_MEDIA,
          variants: true,
        });
        return { status: 200, body: toProductDetailDto(product, images) };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/products/:productId/inventory",
      version: 1,
      permission: "inventory:read",
      summary: "Get a product's stock across every warehouse",
      schema: { params: productInventoryParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.inventory.inventoryForProduct(context.principal, {
          ...params,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) {
          return response;
        }
        return {
          status: 200,
          body: (response.body as readonly InventoryItem[]).map(toProductInventoryRowDto),
        };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Update a product's name, slug and details",
      schema: { params: productIdParams, body: updateProductBody },
      handle: ({ params, body, context }) =>
        admin.products.updateProduct(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/publish",
      version: 1,
      permission: "products:publish",
      idempotent: true,
      summary: "Publish a product",
      schema: { params: productIdParams },
      handle: ({ params, context }) =>
        admin.products.publishProduct(context.principal, {
          ...params,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/schedule-publish",
      version: 1,
      permission: "products:publish",
      idempotent: true,
      summary: "Schedule a product to publish in the future",
      schema: { params: productIdParams, body: schedulePublishProductBody },
      handle: ({ params, body, context }) =>
        admin.products.schedulePublishProduct(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/unpublish",
      version: 1,
      permission: "products:publish",
      idempotent: true,
      summary: "Unpublish a product",
      schema: { params: productIdParams },
      handle: ({ params, context }) =>
        admin.products.unpublishProduct(context.principal, {
          ...params,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/unlist",
      version: 1,
      permission: "products:publish",
      idempotent: true,
      summary: "Unlist a product (sellable by direct link only, never listed)",
      schema: { params: productIdParams },
      handle: ({ params, context }) =>
        admin.products.unlistProduct(context.principal, {
          ...params,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/archive",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Archive a product",
      schema: { params: productIdParams },
      handle: ({ params, context }) =>
        admin.products.archiveProduct(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/delete",
      version: 1,
      permission: "products:delete",
      idempotent: true,
      summary: "Soft-delete a product",
      schema: { params: productIdParams },
      handle: ({ params, context }) =>
        admin.products.deleteProduct(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/variants",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Add a variant to a product",
      schema: { params: productIdParams, body: addVariantBody },
      handle: ({ params, body, context }) =>
        admin.products.addVariant(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/variants/:variantId/remove",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Remove a variant from a product",
      schema: { params: variantIdParams },
      handle: ({ params, context }) =>
        admin.products.removeVariant(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/variants/:variantId",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Edit a variant (sku, price, attributes, option selection)",
      schema: { params: variantIdParams, body: updateVariantBody },
      handle: ({ params, body, context }) =>
        admin.products.updateVariant(context.principal, {
          ...params,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/options",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Replace a product's declared option set",
      schema: { params: productIdParams, body: setProductOptionsBody },
      handle: ({ params, body, context }) =>
        admin.products.setProductOptions(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/seo",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Set a product's SEO overrides",
      schema: { params: productIdParams, body: setProductSeoBody },
      handle: ({ params, body, context }) =>
        admin.products.setProductSeo(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/brand",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Assign or clear a product's brand",
      schema: { params: productIdParams, body: setProductBrandBody },
      handle: ({ params, body, context }) =>
        admin.products.setProductBrand(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/categories",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Set a product's category assignments",
      schema: { params: productIdParams, body: assignCategoriesBody },
      handle: ({ params, body, context }) =>
        admin.products.assignCategories(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/products/:productId/media",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Attach a media asset to a product",
      schema: { params: productIdParams, body: attachMediaBody },
      handle: ({ params, body, context }) =>
        admin.products.attachMedia(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "PUT",
      path: "/products/:productId/variants/:variantId/image",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Set or clear a variant's image (one of the product's own media)",
      schema: { params: variantIdParams, body: variantImageBody },
      handle: ({ params, body, context }) =>
        admin.products.setVariantImage(context.principal, {
          ...params,
          mediaId: body.mediaId,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "DELETE",
      path: "/products/:productId/media/:assetId",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Detach a media asset from a product",
      schema: { params: assetIdParams },
      handle: ({ params, context }) =>
        admin.products.detachMedia(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "PUT",
      path: "/products/:productId/media",
      version: 1,
      permission: "products:update",
      idempotent: true,
      summary: "Reorder a product's attached media",
      schema: { params: productIdParams, body: reorderMediaBody },
      handle: ({ params, body, context }) =>
        admin.products.reorderMedia(context.principal, {
          productId: params.productId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "GET",
      path: "/categories",
      version: 1,
      permission: "categories:read",
      summary: "List categories (cursor-paginated)",
      schema: { querystring: listCategoriesQuery },
      // ADR-0014: ListCategoriesInput now requires tenantId — same source as every product route.
      handle: async ({ query, context }) =>
        mapPage(
          await admin.products.listCategories(context.principal, {
            ...query,
            tenantId: context.tenantId,
          }),
          toCategoryDto,
        ),
    }),
    defineRoute({
      method: "POST",
      path: "/categories",
      version: 1,
      permission: "categories:create",
      idempotent: true,
      summary: "Create a category",
      schema: { body: createCategoryBody },
      handle: ({ body, context }) =>
        admin.products.createCategory(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/categories/:categoryId/move",
      version: 1,
      permission: "categories:update",
      idempotent: true,
      summary: "Reparent a category",
      schema: { params: categoryIdParams, body: moveCategoryBody },
      handle: ({ params, body, context }) =>
        admin.products.moveCategory(context.principal, {
          categoryId: params.categoryId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/categories/:categoryId/delete",
      version: 1,
      permission: "categories:delete",
      idempotent: true,
      summary: "Soft-delete a category (rejected if it has live children)",
      schema: { params: categoryIdParams },
      handle: ({ params, context }) =>
        admin.products.deleteCategory(context.principal, {
          ...params,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "GET",
      path: "/brands",
      version: 1,
      permission: "brands:read",
      summary: "List brands (cursor-paginated)",
      schema: { querystring: listCategoriesQuery },
      // ADR-0014: ListBrandsInput now requires tenantId — same source as every product route.
      handle: async ({ query, context }) =>
        mapPage(
          await admin.products.listBrands(context.principal, {
            ...query,
            tenantId: context.tenantId,
          }),
          toBrandDto,
        ),
    }),
    defineRoute({
      method: "POST",
      path: "/brands",
      version: 1,
      permission: "brands:create",
      idempotent: true,
      summary: "Create a brand",
      schema: { body: createBrandBody },
      handle: ({ body, context }) =>
        admin.products.createBrand(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/brands/:brandId",
      version: 1,
      permission: "brands:update",
      idempotent: true,
      summary: "Rename a brand",
      schema: { params: brandIdParams, body: updateBrandBody },
      handle: ({ params, body, context }) =>
        admin.products.updateBrand(context.principal, {
          id: params.brandId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/brands/:brandId/delete",
      version: 1,
      permission: "brands:delete",
      idempotent: true,
      summary: "Soft-delete a brand",
      schema: { params: brandIdParams },
      handle: ({ params, context }) =>
        admin.products.deleteBrand(context.principal, {
          brandId: params.brandId,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/orders",
      version: 1,
      permission: "orders:place",
      idempotent: true,
      summary: "Place an order (backoffice)",
      schema: { body: placeOrderBody },
      handle: ({ body, context }) =>
        admin.orders.placeOrder(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/refund",
      version: 1,
      permission: "orders:refund",
      // Not `idempotent` (M7): a stored answer would hide what became of an unconfirmed refund. `attemptId`
      // is what makes a repeat safe.
      summary: "Refund an order (safe to repeat with the same attemptId)",
      schema: { params: orderIdParams, body: orderRefundBody },
      handle: ({ params, body, context }) =>
        admin.orders.refundOrder(context.principal, {
          orderId: params.orderId,
          tenantId: context.tenantId,
          ...(body?.attemptId === undefined ? {} : { attemptId: body.attemptId }),
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/orders/from-checkout",
      version: 1,
      permission: "orders:create_from_checkout",
      idempotent: true,
      summary: "Create an order from Checkout's order-draft snapshot",
      schema: { body: createOrderFromCheckoutBody },
      handle: async ({ body, context }): Promise<AdminResponse> => {
        const draftResponse = await admin.checkout.generateOrderDraft(context.principal, {
          tenantId: context.tenantId,
          checkoutSessionId: body.checkoutRef,
        });
        if (draftResponse.status < 200 || draftResponse.status >= 300) {
          return draftResponse;
        }
        const draft = draftResponse.body as OrderDraft;
        if (draft.totals.currency !== body.currency) {
          return {
            status: 409,
            body: {
              message: "Checkout session currency does not match the requested order currency",
            },
          };
        }
        return admin.orders.createFromCheckout(context.principal, {
          ...body,
          totals: {
            subtotalMinor: draft.totals.subtotalMinor,
            taxMinor: draft.totals.taxMinor,
            shippingMinor: draft.totals.shippingMinor,
            discountMinor: draft.totals.discountMinor,
            totalMinor: draft.totals.totalMinor,
          },
          tenantId: context.tenantId,
        });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/advance",
      version: 1,
      permission: "orders:advance",
      idempotent: true,
      summary:
        "Advance an order to an explicit, validated lifecycle status (payment completion excluded — see /mark-paid)",
      schema: { params: orderIdParams, body: advanceOrderBody },
      handle: ({ params, body, context }) =>
        admin.orders.advanceOrder(
          context.principal,
          {
            orderId: params.orderId,
            tenantId: context.tenantId,
            toStatus: body.toStatus as Parameters<typeof admin.orders.advanceOrder>[1]["toStatus"],
          },
          // Starting fulfilment by a bare status change skips the ports but not the refund (R12).
          body.toStatus === "fulfillment_requested"
            ? () =>
                refusalForRefundedOrder(
                  admin,
                  context.principal,
                  context.tenantId,
                  params.orderId,
                  { exemptAlreadyRequested: true },
                )
            : undefined,
        ),
    }),
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/mark-paid",
      version: 1,
      permission: "orders:mark_paid",
      idempotent: true,
      summary:
        "Mark an order paid (the one authoritative payment-completion path — legacy and checkout/saga orders alike)",
      schema: { params: orderIdParams, body: markOrderPaidBody },
      handle: ({ params, body, context }) =>
        admin.orders.markOrderPaid(context.principal, {
          orderId: params.orderId,
          tenantId: context.tenantId,
          paymentRef: body.paymentRef,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/request-payment-capture",
      version: 1,
      permission: "orders:request_payment_capture",
      summary: "Request payment capture via the PaymentPort",
      schema: { params: orderIdParams },
      handle: ({ params, context }) =>
        admin.orders.requestPaymentCapture(context.principal, {
          orderId: params.orderId,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/request-fulfillment",
      version: 1,
      permission: "orders:request_fulfillment",
      summary: "Request fulfillment via the Inventory/Shipping ports",
      schema: { params: orderIdParams },
      handle: ({ params, context }) =>
        admin.orders.requestFulfillment(
          context.principal,
          { orderId: params.orderId, tenantId: context.tenantId },
          // The same refunded-order preflight as POST /fulfillments, before any Inventory/Shipping call;
          // an order that already carries its request keeps its idempotent answer (R12, BC-I1).
          () =>
            refusalForRefundedOrder(admin, context.principal, context.tenantId, params.orderId, {
              exemptAlreadyRequested: true,
            }),
        ),
    }),
    defineRoute({
      method: "GET",
      path: "/orders",
      version: 1,
      permission: "orders:read",
      summary:
        "List orders by Shopify view (all/unfulfilled/unpaid/open/archived), most recent first",
      schema: { querystring: listOrdersQuery },
      handle: async ({ query, context }): Promise<AdminResponse> => {
        const { view, fulfillment, tag, ...filters } = query;
        const found = await listOrdersForView(
          admin,
          context.principal,
          context.tenantId,
          resolveOrderView(view, fulfillment),
          { ...filters, ...(tag === undefined ? {} : { tags: tag }) },
        );
        if (!found.ok) return found.response;
        const orders = found.page.items;
        // Each row's payment status depends on its recorded refunds: one batched read for the page, and
        // an unreadable money record is a 503, never a list of event-only statuses (R4).
        const refunds = await refundTotalsFor(
          admin,
          context.principal,
          context.tenantId,
          orders.map((order) => order.id.toString()),
        );
        if (!refunds.ok) return refunds.response;
        const annotations = await orderAnnotationsFor(
          admin,
          context.principal,
          context.tenantId,
          orders.map((order) => order.id.toString()),
        );
        if (!annotations.ok) return annotations.response;
        const customerNames = await customerNamesFor(
          admin,
          context.principal,
          context.tenantId,
          orders,
        );
        return {
          status: 200,
          body: {
            items: orders.map((order) =>
              toOrderListItemDto(
                order,
                factsOfOrder(found.facts, order.id.toString()),
                customerNames,
                annotations.byOrder.get(order.id.toString()),
                completedMinorOf(refunds.byOrder, order.id.toString()),
              ),
            ),
            pageInfo: found.page.pageInfo,
            // R7: an API that predates the payment filter silently drops it; this marker lets the web
            // tell "filter applied" from "filter ignored".
            supportsPaymentStatusFilter: true,
            // Wave 3b-1b-2: absence (an older API) means partial fulfilment is unsupported.
            supportsPartialFulfillment: admin.partialFulfillmentEnabled === true,
          },
        };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/orders/:orderId",
      version: 1,
      permission: "orders:read",
      summary: "Get a single order",
      schema: { params: orderIdParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.orders.getOrder(context.principal, {
          tenantId: context.tenantId,
          orderId: params.orderId,
        });
        if (response.status !== 200) {
          return response;
        }
        const order = response.body as Order;
        const facts = await fulfillmentFactsOf(admin, context.principal, context.tenantId, [
          linesOfOrder(order),
        ]);
        if (!facts.ok) return facts.response;
        const annotations = await orderAnnotationsFor(admin, context.principal, context.tenantId, [
          order.id.toString(),
        ]);
        if (!annotations.ok) return annotations.response;
        const timeline = await admin.orders.orderTimeline(context.principal, {
          tenantId: context.tenantId,
          orderId: order.id.toString(),
        });
        if (timeline.status !== 200) return timeline;
        const view = timeline.body as OrderTimelineView;
        // The order's recorded refunds are a REQUIRED money fact (payment status, balance, canRefund):
        // when they cannot be read the page is a 503, never an event-only status with a refund button.
        const records = await refundRecordsFor(
          admin,
          context.principal,
          context.tenantId,
          order.id.toString(),
        );
        if (!records.ok) return records.response;
        const chosen = await admin.orderRefundPage.requestsOf(context.principal, {
          tenantId: context.tenantId,
          orderId: order.id.toString(),
        });
        if (chosen.status !== 200) return chosen;
        const refundRequests = chosen.body as OrderRefundRequestsView;
        // How the customer pays is cosmetic: a payment that cannot be read shows as a dash, it does
        // not fail the order page — but then the intent-backed balance is 0 and canRefund false.
        let paymentProvider: string | null = null;
        let intentRemainingMinor: number | null = null;
        let unconfirmedRefund: UnconfirmedRefundDto | undefined;
        let refundDetails: ReturnType<typeof refundDetailsOf> | undefined;
        if (order.paymentRef !== undefined) {
          try {
            const intent = await admin.orders.paymentIntentOf(context.principal, {
              tenantId: context.tenantId,
              paymentIntentId: order.paymentRef,
            });
            if (intent.status === 200) {
              const linked = intent.body as PaymentIntent;
              const now = admin.now();
              paymentProvider = linked.provider;
              if (REFUNDABLE_INTENT_STATUSES.has(linked.status.value)) {
                intentRemainingMinor = linked.refundableMinorAt(now);
              }
              unconfirmedRefund = unconfirmedRefundOf(linked, now);
              refundDetails = refundDetailsOf(linked, refundRequests);
            }
          } catch (error) {
            logger.warn("order detail: linked payment unreadable", {
              tenantId: context.tenantId,
              orderId: order.id.toString(),
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        const lineImages = await resolveLineImages(
          admin,
          context.tenantId,
          order.items.map((item) => ({
            productId: item.snapshot.productId,
            variantId: item.snapshot.variantRef ?? null,
          })),
        );
        return {
          status: 200,
          body: {
            ...toOrderDetailDto(
              order,
              factsOfOrder(facts.byOrder, order.id.toString()),
              paymentProvider,
              orderRefundFieldsOf(
                order,
                records.records,
                intentRemainingMinor,
                unconfirmedRefund,
                refundDetails,
              ),
              refundRequests.requests,
              lineImages,
              annotations.byOrder.get(order.id.toString()),
              view.entries.map((entry) =>
                toTimelineEntryDto(entry, {
                  actorRef: context.principal.id,
                  canModerate: view.canModerate,
                }),
              ),
              admin.partialFulfillmentEnabled === true,
            ),
            ...(await admin.orderCancel.viewOf(context.tenantId, order)),
            ...(await admin.orderEdit.viewOf(context.principal, context.tenantId, order)),
          },
        };
      },
    }),
    // Wave 1b: registered before `GET /customers/:customerId` so `/customers/export-rows` is not
    // swallowed by the `:customerId` parameter.
    ...customerRoutes(admin),
    // Wave 1c: `/customer-segments/preview` and `/store-currency` are registered before `:segmentId`.
    ...customerSegmentRoutes(admin),
    // Wave 1d: Settings > Users and permissions (`/staff/invitations/...` before `/staff/:principalExternalId/...`).
    ...staffRoutes(admin),
    defineRoute({
      method: "GET",
      path: "/customers",
      version: 1,
      permission: "customers:read",
      summary: "List customers, most recently registered first (cursor-paginated)",
      schema: { querystring: listCustomersQuery },
      // ADR-0014: ListCustomersInput now requires tenantId — sourced from the already-verified
      // context.tenantId (packages/http's tenant-resolution chain), never from the query string.
      handle: async ({ query, context }): Promise<AdminResponse> => {
        const { segmentId, ...page } = query;
        // Wave 1c: a segment filter is answered from the live segment query, in the same list shape.
        if (segmentId !== undefined) {
          const response = await admin.customerSegments.members(context.principal, {
            tenantId: context.tenantId,
            segmentId,
            first: page.first ?? DEFAULT_CUSTOMER_PAGE_SIZE,
            ...(page.after === undefined ? {} : { after: page.after }),
            ...(page.search === undefined ? {} : { search: page.search }),
          });
          if (response.status !== 200) return response;
          const members = response.body as SegmentMembersPage;
          return {
            status: 200,
            body: {
              items: members.items.map((member): CustomerListItemDto => ({
                id: member.id,
                name: member.name,
                email: member.email,
              })),
              pageInfo: members.pageInfo,
            },
          };
        }
        return mapPage(
          await admin.customers.listCustomers(context.principal, {
            ...page,
            tenantId: context.tenantId,
          }),
          toCustomerListItemDto,
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/customers/:customerId",
      version: 1,
      permission: "customers:read",
      summary: "Get a single customer",
      schema: { params: customerIdParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        // ADR-0014: GetCustomerInput now requires tenantId — same source as above.
        const response = await admin.customers.getCustomer(context.principal, {
          ...params,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) {
          return response;
        }
        const customer = response.body as Customer;
        // A failed annotations read is that error response — never a detail without its note/tags.
        const annotations = await annotationsOfCustomer(
          admin,
          context.principal,
          context.tenantId,
          customer.id.toString(),
        );
        if (!annotations.ok) return annotations.response;
        return { status: 200, body: toCustomerDetailDto(customer, annotations) };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/finance/accounts",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Create a chart-of-accounts entry",
      schema: { body: createAccountBody },
      // ADR-0014: Finance's use-case inputs now require tenantId — sourced from the
      // already-verified context.tenantId (packages/http's tenant-resolution chain), same
      // convention as every catalog/products route above.
      handle: ({ body, context }) =>
        admin.finance.createAccount(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/cost-centers",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Create a cost center",
      schema: { body: createCostCenterBody },
      handle: ({ body, context }) =>
        admin.finance.createCostCenter(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/expense-categories",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Create an expense category",
      schema: { body: createExpenseCategoryBody },
      handle: ({ body, context }) =>
        admin.finance.createExpenseCategory(context.principal, {
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/tax-profiles",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Define a jurisdiction's tax profile",
      schema: { body: defineTaxProfileBody },
      handle: ({ body, context }) =>
        admin.finance.defineTaxProfile(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/product-costs",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Record an effective-dated product cost snapshot",
      schema: { body: setProductCostBody },
      handle: ({ body, context }) =>
        admin.finance.setProductCost(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/fiscal-periods",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Open a fiscal period",
      schema: { body: openFiscalPeriodBody },
      handle: ({ body, context }) =>
        admin.finance.openFiscalPeriod(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/fiscal-periods/:periodId/close",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Close a fiscal period (step-up)",
      schema: { params: fiscalPeriodIdParams },
      handle: ({ params, context }) =>
        admin.finance.closeFiscalPeriod(context.principal, {
          periodId: params.periodId,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/exchange-rates",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Set a new historical exchange rate (step-up)",
      schema: { body: setExchangeRateBody },
      handle: ({ body, context }) =>
        admin.finance.setExchangeRate(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/expenses",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Record a merchant expense",
      schema: { body: recordExpenseBody },
      handle: ({ body, context }) =>
        admin.finance.recordExpense(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/budgets",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Create a budget",
      schema: { body: createBudgetBody },
      handle: ({ body, context }) =>
        admin.finance.createBudget(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/budgets/:budgetId/revise",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Revise a budget's amount",
      schema: { params: budgetIdParams, body: reviseBudgetBody },
      handle: ({ params, body, context }) =>
        admin.finance.reviseBudget(context.principal, {
          budgetId: params.budgetId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/manual-adjustments",
      version: 1,
      permission: "finance:manage",
      idempotent: true,
      summary: "Post a manual balanced adjustment journal (step-up)",
      schema: { body: recordManualAdjustmentBody },
      handle: ({ body, context }) =>
        admin.finance.recordManualAdjustment(context.principal, {
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/finance/forecasts",
      version: 1,
      permission: "finance:read",
      idempotent: false,
      summary: "Generate an AI forecast proposal (proposes-only)",
      schema: { body: generateForecastBody },
      handle: ({ body, context }) => admin.finance.generateForecast(context.principal, body),
    }),
    defineRoute({
      method: "GET",
      path: "/finance/trial-balance",
      version: 1,
      permission: "finance:read",
      summary: "Trial balance for a period",
      schema: { querystring: periodRangeQuery },
      handle: ({ query, context }) =>
        admin.finance.trialBalance(context.principal, { ...query, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "GET",
      path: "/finance/income-statement",
      version: 1,
      permission: "finance:read",
      summary: "Income statement for a period",
      schema: { querystring: periodRangeQuery },
      handle: ({ query, context }) =>
        admin.finance.incomeStatement(context.principal, { ...query, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "GET",
      path: "/finance/balance-sheet",
      version: 1,
      permission: "finance:read",
      summary: "Balance sheet as of a period end",
      schema: { querystring: periodRangeQuery },
      handle: ({ query, context }) =>
        admin.finance.balanceSheet(context.principal, { ...query, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "GET",
      path: "/finance/read-models/:model/:key",
      version: 1,
      permission: "finance:read",
      summary: "A single projected Finance read-model row",
      schema: { params: readModelParams },
      handle: ({ params, context }) =>
        admin.finance.getReadModel(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "GET",
      path: "/finance/read-models/:model",
      version: 1,
      permission: "finance:read",
      summary:
        "Paginated rows for a Finance read model (dimension/periodKey filter, sort, cursor; limit <= 200)",
      schema: { params: readModelListParams, querystring: readModelQuery },
      handle: ({ params, query, context }) =>
        admin.finance.queryReadModel(context.principal, {
          model: params.model,
          ...query,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/users",
      version: 1,
      permission: "users:create",
      idempotent: true,
      summary: "Create a user",
      schema: { body: createUserBody },
      handle: ({ body, context }) => admin.access.createUser(context.principal, body),
    }),
    defineRoute({
      method: "POST",
      path: "/users/:userId",
      version: 1,
      permission: "users:rename",
      idempotent: true,
      summary: "Rename a user",
      schema: { params: userIdParams, body: renameUserBody },
      handle: ({ params, body, context }) =>
        admin.access.renameUser(context.principal, { userId: params.userId, ...body }),
    }),
    defineRoute({
      method: "POST",
      path: "/users/:userId/deactivate",
      version: 1,
      permission: "users:deactivate",
      idempotent: true,
      summary: "Deactivate a user",
      schema: { params: userIdParams, body: tenantScopedBody },
      handle: ({ params, body, context }) =>
        admin.access.deactivateUser(context.principal, { userId: params.userId, ...body }),
    }),
    defineRoute({
      method: "POST",
      path: "/organizations",
      version: 1,
      permission: "organizations:create",
      idempotent: true,
      summary: "Create an organization",
      schema: { body: createOrganizationBody },
      handle: ({ body, context }) => admin.access.createOrganization(context.principal, body),
    }),
    defineRoute({
      method: "POST",
      path: "/organizations/:organizationId/archive",
      version: 1,
      permission: "organizations:archive",
      idempotent: true,
      summary: "Archive an organization",
      schema: { params: organizationIdParams, body: tenantScopedBody },
      handle: ({ params, body, context }) =>
        admin.access.archiveOrganization(context.principal, {
          organizationId: params.organizationId,
          ...body,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/memberships",
      version: 1,
      permission: "memberships:add",
      idempotent: true,
      summary: "Add a user to an organization with a role",
      schema: { body: addMembershipBody },
      handle: ({ body, context }) => admin.access.addMembership(context.principal, body),
    }),
    defineRoute({
      method: "POST",
      path: "/memberships/:membershipId/role",
      version: 1,
      permission: "memberships:change_role",
      idempotent: true,
      summary: "Change a membership's role",
      schema: { params: membershipIdParams, body: changeMembershipRoleBody },
      handle: ({ params, body, context }) =>
        admin.access.changeMembershipRole(context.principal, {
          membershipId: params.membershipId,
          ...body,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/price-lists",
      version: 1,
      permission: "pricing:create_price_list",
      idempotent: true,
      summary: "Create a draft price list",
      schema: { body: createPriceListBody },
      handle: ({ body, context }) =>
        admin.pricing.createPriceList(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/price-lists/:priceListId/activate",
      version: 1,
      permission: "pricing:activate_price_list",
      idempotent: true,
      summary: "Activate a draft price list",
      schema: { params: priceListIdParams },
      handle: ({ params, context }) =>
        admin.pricing.activatePriceList(context.principal, {
          ...params,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/prices",
      version: 1,
      permission: "pricing:create_price",
      idempotent: true,
      summary: "Create a price (compare-at/cost/effective window/tax class optional)",
      schema: { body: createPriceBody },
      handle: ({ body, context }) =>
        admin.pricing.createPrice(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/prices/:priceId",
      version: 1,
      permission: "pricing:change_price",
      idempotent: true,
      summary: "Change a price's amount (and optionally compare-at/cost)",
      schema: { params: priceIdParams, body: changePriceBody },
      handle: ({ params, body, context }) =>
        admin.pricing.changePrice(context.principal, {
          priceId: params.priceId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/prices/:priceId/publish",
      version: 1,
      permission: "pricing:publish_price",
      idempotent: true,
      summary: "Publish a draft price",
      schema: { params: priceIdParams },
      handle: ({ params, context }) =>
        admin.pricing.publishPrice(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/tax-classes",
      version: 1,
      permission: "pricing:create_tax_class",
      idempotent: true,
      summary: "Create a tax classification",
      schema: { body: createTaxClassBody },
      handle: ({ body, context }) =>
        admin.pricing.createTaxClass(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/pricing-rules",
      version: 1,
      permission: "pricing:create_pricing_rule",
      idempotent: true,
      summary: "Create a list-price adjustment rule (percentage capped at 100)",
      schema: { body: createPricingRuleBody },
      handle: ({ body, context }) =>
        admin.pricing.createPricingRule(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/inventory/receive",
      version: 1,
      permission: "inventory:receive",
      idempotent: true,
      summary: "Receive stock for a product at a warehouse",
      schema: { body: receiveStockBody },
      handle: async ({ body, context }): Promise<AdminResponse> => {
        const checked = await resolveStockTarget(admin.stockTargets, context.tenantId, body);
        if (!checked.ok) return checked.response;
        return admin.inventory.receiveStock(
          context.principal,
          toReceiveInput(body, {
            tenantId: context.tenantId,
            actorId: context.principal.id,
            target: checked.target,
          }),
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/inventory/adjust",
      version: 1,
      permission: "inventory:adjust",
      idempotent: true,
      summary: "Set an item's available or on-hand stock, or change it by a signed amount",
      schema: { body: adjustInventoryBody },
      handle: async ({ body, context }): Promise<AdminResponse> => {
        const checked = await resolveStockTarget(admin.stockTargets, context.tenantId, body);
        if (!checked.ok) return checked.response;
        return admin.inventory.adjustStock(
          context.principal,
          toAdjustInput(body, {
            tenantId: context.tenantId,
            actorId: context.principal.id,
            target: checked.target,
          }),
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/inventory/reserve",
      version: 1,
      permission: "inventory:reserve",
      summary: "Reserve available stock for an order/cart",
      schema: { body: reserveStockBody },
      handle: ({ body, context }) =>
        admin.inventory.reserveStock(context.principal, { ...body, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/inventory/release",
      version: 1,
      permission: "inventory:release",
      idempotent: true,
      summary: "Release a held reservation",
      schema: { body: releaseReservationBody },
      handle: ({ body, context }) =>
        admin.inventory.releaseReservation(context.principal, {
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/inventory/commit",
      version: 1,
      permission: "inventory:commit",
      idempotent: true,
      summary: "Commit a held reservation (ADR-0013 fulfillment step)",
      schema: { body: commitReservationBody },
      handle: ({ body, context }) =>
        admin.inventory.commitReservation(context.principal, {
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/inventory/transfer",
      version: 1,
      permission: "inventory:transfer",
      summary: "Transfer unreserved stock between warehouses",
      schema: { body: transferStockBody },
      handle: async ({ body, context }): Promise<AdminResponse> => {
        // BOTH locations must be real, active and owned by the tenant before any stock moves
        const source = await resolveStockTarget(admin.stockTargets, context.tenantId, {
          productId: body.productId,
          variantId: body.variantId,
          warehouseId: body.sourceWarehouseId,
        });
        if (!source.ok) return source.response;
        const destination = await resolveStockTarget(admin.stockTargets, context.tenantId, {
          productId: body.productId,
          variantId: body.variantId,
          warehouseId: body.destinationWarehouseId,
        });
        if (!destination.ok) return destination.response;
        return admin.inventory.transferStock(
          context.principal,
          toTransferInput(body, {
            tenantId: context.tenantId,
            actorId: context.principal.id,
            target: source.target,
          }),
        );
      },
    }),
    defineRoute({
      method: "GET",
      path: "/warehouses",
      version: 1,
      permission: "inventory:read",
      summary: "List warehouses (stock locations)",
      schema: { querystring: listWarehousesQuery },
      handle: async ({ query, context }): Promise<AdminResponse> => {
        const response = await admin.inventory.listWarehouses(context.principal, {
          ...query,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) return response;
        const page = response.body as Paginated<WarehouseOutput>;
        return {
          status: 200,
          body: {
            items: page.items.map((w) => ({
              id: w.warehouseId,
              code: w.code,
              name: w.name,
              status: w.status,
            })),
            pageInfo: page.pageInfo,
          },
        };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/warehouses",
      version: 1,
      permission: "warehouse:register",
      idempotent: true,
      summary: "Register a warehouse",
      schema: { body: registerWarehouseBody },
      handle: ({ body, context }) =>
        admin.inventory.registerWarehouse(context.principal, {
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/warehouses/:warehouseId/deactivate",
      version: 1,
      permission: "warehouse:deactivate",
      idempotent: true,
      summary: "Deactivate a warehouse",
      schema: { params: warehouseIdParams },
      handle: ({ params, context }) =>
        admin.inventory.deactivateWarehouse(context.principal, {
          ...params,
          tenantId: context.tenantId,
        }),
    }),
    ...inventoryReadRoutes(admin),
    ...analyticsRoutes(admin),
    ...salesAnalyticsRoutes(admin),
    ...automationRoutes(admin),
    ...cartRoutes(admin),
    ...collectionsRoutes(admin),
    ...checkoutRoutes(admin),
    ...paymentsRoutes(admin),
    ...orderRefundPageRoutes(admin),
    ...orderCancelRoutes(admin),
    ...orderEditRoutes(admin),
    ...paymentsWebhookRoutes(admin),
    ...publicCarrierWebhookRoutes(admin),
    ...platformBillingRoutes(admin),
    ...fulfillmentRoutes(admin),
    ...orderOperationsRoutes(admin),
    ...orderAnnotationRoutes(admin),
    ...abandonedCheckoutRoutes(admin),
    ...draftOrderRoutes(admin),
    ...shippingRoutes(admin),
    ...shippingZonesRoutes(admin),
    ...carrierSettingsRoutes(admin),
    ...carrierShippingRoutes(admin),
    ...taxesRoutes(admin),
    ...returnsRoutes(admin),
    ...reviewsRoutes(admin),
    ...searchRoutes(admin),
    ...securityAiGovernanceRoutes(admin),
    ...securityAuthorizationRoutes(admin),
    ...securityIdentityRoutes(admin),
    ...pinProcessWideReads(securityOperationsRoutes(admin)),
    ...securitySecretsRoutes(admin),
    ...pinProcessWideReads(securitySessionsRoutes(admin)),
    ...notificationsRoutes(admin),
    ...contentRoutes(admin),
    ...couponsRoutes(admin),
    ...localizationRoutes(admin),
    ...loyaltyRoutes(admin),
    ...seoRoutes(admin),
    ...componentsRoutes(admin),
    ...themeRoutes(admin),
    ...experienceRoutes(admin),
    ...experimentationRoutes(admin),
    ...featureFlagsRoutes(admin),
    ...featureRegistryRoutes(admin),
    ...pagesRoutes(admin),
    ...mediaLibraryRoutes(admin),
    ...onlineStoreRoutes(admin),
    ...(() => {
      const tenancy = tenancyRoutes(admin, {
        ...(options.onTenantLifecycleChange === undefined
          ? {}
          : { onLifecycleChange: options.onTenantLifecycleChange }),
      });
      return platformOperatorOnly(tenancy);
    })(),
    // Store settings are per request tenant (the repository takes the tenant per call), so they sit
    // outside the pinned tenancy family and work for every merchant under TENANT_MODE=multi.
    ...storeSettingsRoutes(admin),
    ...checkoutSettingsRoutes(admin),
    ...notificationSettingsRoutes(admin, options.rateLimiter),
    ...emailConnectionRoutes(admin, options.rateLimiter),
    ...storeDomainsRoutes(admin),
    ...storeBillingRoutes(admin),
    ...licensingRoutes(admin),
    ...platformRoutes(),
    ...discountsRoutes(admin),
    ...promotionsRoutes(admin),
    ...publicAuthRoutes(admin, options.rateLimiter),
    ...publicStaffAuthRoutes(admin, options.rateLimiter),
    ...publicMerchantRoutes(admin, {
      ...(options.rateLimiter === undefined ? {} : { rateLimiter: options.rateLimiter }),
      ...(options.platformTenantId === undefined
        ? {}
        : { platformTenantId: options.platformTenantId }),
    }),
    ...staffAccountRoutes(admin, options.rateLimiter),
    ...publicCatalogRoutes(admin),
    ...publicCartRoutes(admin),
    ...publicCheckoutRoutes(
      admin,
      options.trackingAttributionSnapshots === undefined
        ? {}
        : { attributionSnapshots: options.trackingAttributionSnapshots },
    ),
    ...publicCheckoutLinkRoutes(admin),
    ...publicShippingRoutes(admin),
    ...publicOnlineStoreRoutes(admin, options.rateLimiter),
    ...publicContentRoutes(admin),
    ...publicReviewsRoutes(admin),
    ...publicWishlistRoutes(admin),
    ...publicLeadsRoutes(admin, options.rateLimiter),
    ...(options.trackingEdge === undefined ? [] : publicTrackingRoutes(options.trackingEdge)),
    ...publicAdPlatformsRoutes(admin),
    ...publicLoyaltyRoutes(admin),
    ...recommendationsRoutes(admin),
    ...reportingRoutes(admin),
    ...wishlistRoutes(admin),
    ...leadsRoutes(admin),
    ...adPlatformsRoutes(admin, {
      ...(options.adPlatformTestEvents === undefined
        ? {}
        : { service: options.adPlatformTestEvents }),
      ...(options.rateLimiter === undefined ? {} : { rateLimiter: options.rateLimiter }),
    }),
    ...(options.trackingBlockedIps === undefined
      ? []
      : blockedIpsRoutes(options.trackingBlockedIps)),
    ...(options.trackingSettings === undefined
      ? []
      : [
          ...trackingSettingsRoutes(options.trackingSettings),
          ...publicTrackingSettingsRoutes(options.trackingSettings),
        ]),
    ...customer360Routes(admin),
  ] as readonly RouteDefinition[];
}
