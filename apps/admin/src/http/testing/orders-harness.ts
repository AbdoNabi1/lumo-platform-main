import { RoleTableAccessControl } from "@platform/auth";
import type { DraftOrderCompletionPort } from "@platform/checkout";
import type { Clock, IdGenerator, Principal } from "@platform/contracts";
import { JsonEventSerializer } from "@platform/domain-events";
import type { FulfillmentNotificationPort } from "@platform/fulfillment";
import type { RouteDefinition } from "@platform/http";
import {
  InMemoryStaffDirectory,
  type InventoryPort,
  type OrderController,
  type OrderRefundSource,
  type ShippingPort,
} from "@platform/orders";
import type { ReturnRequestRepository } from "@platform/returns";
import { wireAdmin, type AdminWiringDeps, type WiredAdmin } from "../../composition";

/** Order operations Part 1 — the real in-memory composition with the real role table. */
export const HARNESS_NOW = new Date("2026-07-05T00:00:00.000Z");
export const HARNESS_TENANT = "shop-a";

export const adminStaff: Principal = {
  id: "staff-admin",
  kind: "staff",
  roles: ["admin"],
  tenantId: HARNESS_TENANT,
};
export const operatorStaff: Principal = {
  id: "staff-op",
  kind: "staff",
  roles: ["operator"],
  tenantId: HARNESS_TENANT,
};
export const viewerStaff: Principal = {
  id: "staff-viewer",
  kind: "staff",
  roles: ["viewer"],
  tenantId: HARNESS_TENANT,
};

export function buildOrdersAdmin(
  options: {
    readonly staffNames?: Readonly<Record<string, string>>;
    /** Order operations Part 3: a clock the test moves (abandoned = idle an hour). */
    readonly clock?: Clock;
    /** Order operations Part 4: replaces Checkout's report to Orders (a stub that throws, say). */
    readonly draftCompletion?: DraftOrderCompletionPort;
    /** Fulfilment's outbound ports (a recording fake, say) — Orders' defaults when absent. */
    readonly inventoryPort?: InventoryPort;
    readonly shippingPort?: ShippingPort;
    /** Wave 3b-1b: a recording fake for the "your order shipped" mail Fulfillment sends. */
    readonly fulfillmentNotifications?: FulfillmentNotificationPort;
    /** Wave 3b-1b: wraps the real stock cleanup runner (observe it, or make it fail). */
    readonly wrapStockCleanupRunner?: AdminWiringDeps["wrapStockCleanupRunner"];
    /** Wave 3b-1b-2: `PARTIAL_FULFILLMENT_ENABLED` (default false, like production). */
    readonly partialFulfillmentEnabled?: boolean;
    /** Wave 3b-1b-3: wraps the real returns stock coordinator (observe it, or replace it). */
    readonly wrapReturnStockPort?: AdminWiringDeps["wrapReturnStockPort"];
  } = {},
): WiredAdmin {
  let n = 0;
  const idGenerator: IdGenerator = {
    generate: () => `00000000-0000-7000-8000-${(n += 1).toString().padStart(12, "0")}`,
  };
  const clock: Clock = options.clock ?? { now: () => HARNESS_NOW };
  return wireAdmin({
    serializer: new JsonEventSerializer(),
    idGenerator,
    clock,
    tenantId: "tenant-local",
    accessControl: new RoleTableAccessControl(),
    ...(options.staffNames === undefined
      ? {}
      : { staffDirectory: new InMemoryStaffDirectory(options.staffNames) }),
    ...(options.draftCompletion === undefined ? {} : { draftCompletion: options.draftCompletion }),
    ...(options.inventoryPort === undefined ? {} : { inventoryPort: options.inventoryPort }),
    ...(options.shippingPort === undefined ? {} : { shippingPort: options.shippingPort }),
    ...(options.fulfillmentNotifications === undefined
      ? {}
      : { fulfillmentNotifications: options.fulfillmentNotifications }),
    ...(options.wrapStockCleanupRunner === undefined
      ? {}
      : { wrapStockCleanupRunner: options.wrapStockCleanupRunner }),
    ...(options.partialFulfillmentEnabled === undefined
      ? {}
      : { partialFulfillmentEnabled: options.partialFulfillmentEnabled }),
    ...(options.wrapReturnStockPort === undefined
      ? {}
      : { wrapReturnStockPort: options.wrapReturnStockPort }),
  });
}

/** A legacy `placed` order (payment pending, open, unfulfilled) — returns its id. */
export async function placeTestOrder(
  admin: WiredAdmin,
  tenantId = HARNESS_TENANT,
): Promise<string> {
  const response = await admin.orders.placeOrder(adminStaff, {
    tenantId,
    customerRef: "customer-1",
    currency: "EGP",
    items: [{ productId: "p-1", name: "Toy Wagon", unitPriceAmountMinor: 1000, quantity: 1 }],
    shippingAddress: { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" },
  });
  if (response.status !== 201) throw new Error(`placeOrder answered ${response.status}`);
  return (response.body as { orderId: string }).orderId;
}

export interface TestOrderLine {
  readonly productId: string;
  readonly quantity: number;
  readonly variantRef?: string;
}

/**
 * A legacy `placed` order with exactly these lines (wave 3b-1b-2: quantity fixtures). Returns its id and each
 * line's canonical `orderItemRef` (the order item id), in the order given.
 */
export async function placeTestOrderWithLines(
  admin: WiredAdmin,
  lines: readonly TestOrderLine[],
  tenantId = HARNESS_TENANT,
): Promise<{ readonly orderId: string; readonly lineRefs: readonly string[] }> {
  const response = await admin.orders.placeOrder(adminStaff, {
    tenantId,
    customerRef: "customer-1",
    currency: "EGP",
    items: lines.map((line) => ({
      productId: line.productId,
      name: `Item ${line.productId}`,
      unitPriceAmountMinor: 1000,
      quantity: line.quantity,
      ...(line.variantRef === undefined
        ? {}
        : { variantRef: line.variantRef, sku: `SKU-${line.variantRef}`, variantTitle: null }),
    })),
    shippingAddress: { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" },
  });
  if (response.status !== 201) throw new Error(`placeOrder answered ${response.status}`);
  const orderId = (response.body as { orderId: string }).orderId;
  const loaded = await admin.orders.getOrder(adminStaff, { tenantId, orderId });
  if (loaded.status !== 200) throw new Error(`getOrder answered ${loaded.status}`);
  const placed = loaded.body as { items: readonly { id: { toString(): string } }[] };
  return { orderId, lineRefs: placed.items.map((item) => item.id.toString()) };
}

/**
 * A lifecycle order (`createFromCheckout`, total 1000) advanced and paid up to `ready_for_fulfillment` —
 * the state an old-web "Request fulfillment" button is offered in. Returns its id.
 */
export async function placeReadyOrder(admin: WiredAdmin): Promise<string> {
  const controller = (admin.orders as unknown as { readonly orders: OrderController }).orders;
  const address = { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" };
  const created = await controller.createFromCheckout({
    tenantId: HARNESS_TENANT,
    checkoutRef: "checkout-ready",
    customerRef: "customer-1",
    currency: "EGP",
    items: [{ productId: "p-1", name: "Toy Wagon", unitPriceAmountMinor: 1000, quantity: 1 }],
    billingAddress: address,
    shippingAddress: address,
    totals: {
      subtotalMinor: 1000,
      taxMinor: 0,
      shippingMinor: 0,
      discountMinor: 0,
      totalMinor: 1000,
    },
  });
  if (created.status !== 201) throw new Error(`createFromCheckout answered ${created.status}`);
  const orderId = (created.body as { orderId: string }).orderId;
  const step = async (toStatus: string): Promise<void> => {
    const response = await admin.orders.advanceOrder(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderId,
      toStatus: toStatus as Parameters<typeof admin.orders.advanceOrder>[1]["toStatus"],
    });
    if (response.status !== 200) throw new Error(`advance ${toStatus} answered ${response.status}`);
  };
  for (const toStatus of ["confirmed", "awaiting_payment", "payment_requested"])
    await step(toStatus);
  const paid = await admin.orders.markOrderPaid(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderId,
    paymentRef: "pay-1",
  });
  if (paid.status !== 200) throw new Error(`markOrderPaid answered ${paid.status}`);
  await step("ready_for_fulfillment");
  return orderId;
}

/** Runs a route's handler directly (the route-level guard is the server's; controllers still authorize). */
export async function callRoute(
  routes: readonly RouteDefinition[],
  method: RouteDefinition["method"],
  path: string,
  input: {
    readonly params?: unknown;
    readonly query?: unknown;
    readonly body?: unknown;
    /** Request headers as the transport delivers them (lowercase names); absent = none, as before. */
    readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  },
  principal: Principal = adminStaff,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const route = routes.find((candidate) => candidate.method === method && candidate.path === path);
  if (route === undefined) throw new Error(`no ${method} ${path} route`);
  return route.handle({
    body: input.body,
    params: input.params,
    query: input.query ?? {},
    context: {
      tenantId: principal.tenantId,
      principal,
      requestId: "req-1",
      correlationId: "corr-1",
      ...(input.headers === undefined ? {} : { headers: input.headers }),
    },
  });
}

/**
 * The return repository the wired admin's lifecycle use cases read and write — the SAME instance, reached through the
 * facade's private fields (test-only, like {@link recordTestRefund}). Downstream tests that need an ACCEPTED return seed
 * it here with `@platform/returns/testing`, because the public legacy accept is gone (409 `UPDATE_REQUIRED`).
 */
export function returnRequestRepositoryOf(admin: WiredAdmin): ReturnRequestRepository {
  const controller = (admin.returns as unknown as { readonly returns: object }).returns as {
    readonly deps: {
      readonly advanceReturn: { readonly deps: { readonly returns: ReturnRequestRepository } };
    };
  };
  return controller.deps.advanceReturn.deps.returns;
}

let refundSeq = 0;

/**
 * Records one completed refund on the order's money record through Orders' real recorder (the same
 * `RecordOrderRefund` the consumer and the order route use). The admin facade exposes only the guarded
 * READS, so the controller is reached through the facade's private field — test-only.
 */
export async function recordTestRefund(
  admin: WiredAdmin,
  orderId: string,
  amountMinor: number,
  options: {
    readonly tenantId?: string;
    readonly source?: OrderRefundSource;
    readonly currency?: string;
  } = {},
): Promise<void> {
  refundSeq += 1;
  const suffix = refundSeq.toString().padStart(12, "0");
  const controller = (admin.orders as unknown as { readonly orders: OrderController }).orders;
  const response = await controller.recordRefund({
    tenantId: options.tenantId ?? HARNESS_TENANT,
    orderId,
    paymentIntentId: `00000000-0000-4000-8000-${suffix}`,
    paymentRefundId: `00000000-0000-4000-9000-${suffix}`,
    amountMinor,
    currency: options.currency ?? "EGP",
    refundedAt: new Date("2026-07-06T10:00:00.000Z"),
    source: options.source ?? "payments_route",
  });
  if (response.status !== 200 || (response.body as { recorded: boolean }).recorded !== true) {
    throw new Error(`recordTestRefund answered ${response.status}`);
  }
}
