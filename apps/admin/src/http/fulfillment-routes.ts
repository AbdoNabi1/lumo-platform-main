import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import {
  classifyFulfilment,
  quantityFulfilmentOf,
  type ConsumptionClass,
  type FulfillmentOrder,
} from "@platform/fulfillment";
import { NotFoundError, toErrorEnvelope, UnexpectedError } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";
import { MANUAL_DISPATCH_START_STATUSES } from "@platform/fulfillment";
import { refusalForRefundedOrder, refusalForShipment } from "./refunded-order-guard";

const createFulfillmentBody = z.object({
  orderRef: z.string().min(1),
  items: z
    .array(
      z.object({
        productRef: z.string().min(1),
        quantity: z.number().int().positive(),
        orderItemRef: z.string().min(1).max(200).optional(),
        variantRef: z.string().min(1).max(200).optional(),
      }),
    )
    .min(1),
});
const fulfillmentOrderIdParams = z.object({ fulfillmentOrderId: z.string().min(1) });
const advanceBody = z.object({ toStatus: z.string().min(1) });
const markShippedBody = z.object({
  carrierName: z.string().max(100).optional(),
  trackingNumber: z.string().max(100).optional(),
  trackingUrl: z.string().max(500).optional(),
});
const recordWebhookBody = z.object({
  carrier: z.string().min(1),
  eventId: z.string().min(1),
  kind: z.string().min(1),
});
const fulfillmentByOrderParams = z.object({ orderId: z.string().min(1) });

/**
 * The `id` column is `@db.Uuid`: a malformed id must answer the same 404 as an unknown one BEFORE the
 * repository (how Prisma answers a malformed uuid is not relied on).
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fulfillmentNotFound(): AdminResponse {
  return { status: 404, body: toErrorEnvelope(new NotFoundError("Fulfillment order not found")) };
}

/** `FulfillmentOrder` (`@platform/fulfillment`) is an `Entity` — same DTO discipline as {@link toOrderListItemDto}. */
export interface FulfillmentDetailDto {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  readonly items: readonly {
    readonly productRef: string;
    readonly quantity: number;
    /** Optional (wave 3b-1b): omitted on fulfilments created before the refs existed. */
    readonly orderItemRef?: string;
    readonly variantRef?: string;
  }[];
  readonly carrier: string | null;
  readonly carrierShipmentId: string | null;
  readonly trackingNumber: string | null;
  readonly deliveredAt: string | null;
  /** Wave 3b-1b, optional on the wire: the manual hand-off's tracking link. */
  readonly trackingUrl?: string | null;
  /** When the fulfilment first entered `shipment_dispatched` under new code; `null` for older ones. */
  readonly dispatchedAt?: string | null;
  readonly packages: readonly {
    readonly reference: string;
    readonly itemRefs: readonly string[];
    readonly weightGrams: number;
  }[];
  /**
   * Wave 3b-1b-2, optional on the wire (absent from an older API): how this fulfilment consumes order
   * quantity — the accounting's own class, so a card can print an honest label without a browser copy
   * of the status table (`closed` after a dispatch is `shipped`, never "currently delivered").
   */
  readonly quantityClass?: ConsumptionClass;
}

export function toFulfillmentDetailDto(fulfillmentOrder: FulfillmentOrder): FulfillmentDetailDto {
  return {
    id: fulfillmentOrder.id.toString(),
    orderRef: fulfillmentOrder.orderRef,
    status: fulfillmentOrder.status.value,
    items: fulfillmentOrder.items.map((item) => ({
      productRef: item.productRef.value,
      quantity: item.quantity,
      ...(item.orderItemRef === undefined ? {} : { orderItemRef: item.orderItemRef }),
      ...(item.variantRef === undefined ? {} : { variantRef: item.variantRef }),
    })),
    // The real carrier reference first, otherwise the manual hand-off's carrier name.
    carrier:
      fulfillmentOrder.carrierReference?.carrier ?? fulfillmentOrder.manualCarrierName ?? null,
    carrierShipmentId: fulfillmentOrder.carrierReference?.carrierShipmentId ?? null,
    trackingNumber: fulfillmentOrder.trackingNumber?.value ?? null,
    deliveredAt: fulfillmentOrder.deliveredAt?.toISOString() ?? null,
    trackingUrl: fulfillmentOrder.trackingUrl ?? null,
    dispatchedAt: fulfillmentOrder.dispatchedAt?.toISOString() ?? null,
    packages: fulfillmentOrder.packages.map((pkg) => ({
      reference: pkg.reference,
      itemRefs: pkg.itemRefs,
      weightGrams: pkg.weightGrams,
    })),
    quantityClass: classifyFulfilment(quantityFulfilmentOf(fulfillmentOrder)).class,
  };
}

/**
 * The Fulfillment admin HTTP surface (Sprint 4.9 — Fulfillment's first HTTP transport, per
 * `SPRINT_4_9_FULFILLMENT_CORE_REPORT.md` §2: "FulfillmentController + FulfillmentAdminController +
 * fulfillment-routes (5 versioned zod routes under /fulfillments: create / transitions / reserve /
 * shipments / webhook)"). Pure delegation — zod validates the boundary, the facade authorizes +
 * audits (AdminGuard), the context owns all behavior.
 */
export function fulfillmentRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "POST",
      path: "/fulfillments",
      version: 1,
      permission: "fulfillment:create",
      idempotent: true,
      summary: "Open a fulfillment order for an order's items",
      schema: { body: createFulfillmentBody },
      handle: async ({ body, context }): Promise<AdminResponse> => {
        const refused = await refusalForRefundedOrder(
          admin,
          context.principal,
          context.tenantId,
          body.orderRef,
        );
        if (refused !== undefined) return refused;
        return admin.fulfillment.create(context.principal, { ...body, tenantId: context.tenantId });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/fulfillments/:fulfillmentOrderId/transitions",
      version: 1,
      permission: "fulfillment:advance",
      idempotent: true,
      summary:
        "Advance a fulfillment order to any status its current status's transition table allows",
      schema: { params: fulfillmentOrderIdParams, body: advanceBody },
      handle: async ({ params, body, context }): Promise<AdminResponse> => {
        // The generic dispatch is the manual hand-off in disguise (the table now has the edge
        // `packing_completed -> shipment_dispatched`): from any manual start status it must pass the SAME
        // order/refund guard and then the SAME use case as `/mark-shipped`. A carrier-managed
        // fulfilment (label attached) and every other status keep the generic path; the use case's own
        // backstop refuses what the table would otherwise let through.
        if (body.toStatus === "shipment_dispatched") {
          const current = await admin.fulfillment.getById(context.principal, {
            tenantId: context.tenantId,
            fulfillmentOrderId: params.fulfillmentOrderId,
          });
          if (current.status !== 200) return current;
          const fulfillmentOrder = current.body as FulfillmentOrder;
          if (MANUAL_DISPATCH_START_STATUSES.includes(fulfillmentOrder.status.value)) {
            const refused = await refusalForShipment(
              admin,
              context.principal,
              context.tenantId,
              fulfillmentOrder.orderRef,
            );
            if (refused !== undefined) return refused;
            return admin.fulfillment.markShipped(context.principal, {
              tenantId: context.tenantId,
              fulfillmentOrderId: params.fulfillmentOrderId,
            });
          }
        }
        return admin.fulfillment.advance(context.principal, {
          fulfillmentOrderId: params.fulfillmentOrderId,
          tenantId: context.tenantId,
          toStatus: body.toStatus as Parameters<typeof admin.fulfillment.advance>[1]["toStatus"],
        });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/fulfillments/:fulfillmentOrderId/reserve",
      version: 1,
      permission: "fulfillment:reserve",
      summary: "Request a stock reservation via the InventoryPort",
      schema: { params: fulfillmentOrderIdParams },
      handle: ({ params, context }) =>
        admin.fulfillment.reserve(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/fulfillments/:fulfillmentOrderId/shipments",
      version: 1,
      permission: "fulfillment:ship",
      idempotent: true,
      summary: "Request a shipment from the carrier via the ShippingProviderPort",
      schema: { params: fulfillmentOrderIdParams },
      handle: ({ params, context }) =>
        admin.fulfillment.ship(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/fulfillments/:fulfillmentOrderId/mark-shipped",
      version: 1,
      permission: "fulfillment:ship",
      idempotent: true,
      summary:
        "Mark a fulfillment order as shipped by hand (no carrier): optional carrier name, tracking number and link",
      schema: { params: fulfillmentOrderIdParams, body: markShippedBody },
      handle: async ({ params, body, context }): Promise<AdminResponse> => {
        // 1. The fulfilment, tenant-scoped: another tenant's id is the same 404 as an unknown one.
        const found = await admin.fulfillment.getById(context.principal, {
          tenantId: context.tenantId,
          fulfillmentOrderId: params.fulfillmentOrderId,
        });
        if (found.status !== 200) return found;
        // 2. The PERSISTED order reference — never a request-supplied order id.
        const { orderRef } = found.body as FulfillmentOrder;
        // 3. Friendly pre-check (order open, not refunded); the lock inside the mutation re-checks openness.
        const refused = await refusalForShipment(
          admin,
          context.principal,
          context.tenantId,
          orderRef,
        );
        if (refused !== undefined) return refused;
        return admin.fulfillment.markShipped(context.principal, {
          tenantId: context.tenantId,
          fulfillmentOrderId: params.fulfillmentOrderId,
          ...body,
        });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/orders/:orderId/fulfillment",
      version: 1,
      permission: "fulfillment:read",
      summary: "Get the fulfillment order opened for an order, if any",
      schema: { params: fulfillmentByOrderParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.fulfillment.getByOrder(context.principal, {
          tenantId: context.tenantId,
          orderRef: params.orderId,
        });
        if (response.status !== 200) {
          return response;
        }
        return { status: 200, body: toFulfillmentDetailDto(response.body as FulfillmentOrder) };
      },
    }),
    // Wave 3b-1b-2: every fulfilment of an order, and one by id. The literal `/orders/:orderId/fulfillments`
    // is distinct from the singular route above (which stays unchanged for old clients: newest, one DTO).
    defineRoute({
      method: "GET",
      path: "/orders/:orderId/fulfillments",
      version: 1,
      permission: "fulfillment:read",
      summary: "List every fulfillment order of an order, oldest first",
      schema: { params: fulfillmentByOrderParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.fulfillment.listByOrder(context.principal, {
          tenantId: context.tenantId,
          orderRef: params.orderId,
        });
        // 401/403/5xx pass through: `{items: []}` means ONLY a successful empty collection.
        if (response.status !== 200) return response;
        const list = response.body;
        if (!Array.isArray(list)) {
          return {
            status: 503,
            body: toErrorEnvelope(new UnexpectedError("The order's fulfilments are unavailable")),
          };
        }
        return {
          status: 200,
          body: { items: (list as readonly FulfillmentOrder[]).map(toFulfillmentDetailDto) },
        };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/fulfillments/:fulfillmentOrderId",
      version: 1,
      permission: "fulfillment:read",
      summary: "Get one fulfillment order by id (tenant-scoped)",
      schema: { params: fulfillmentOrderIdParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        if (!UUID_PATTERN.test(params.fulfillmentOrderId)) return fulfillmentNotFound();
        const response = await admin.fulfillment.getById(context.principal, {
          tenantId: context.tenantId,
          fulfillmentOrderId: params.fulfillmentOrderId,
        });
        if (response.status !== 200) return response;
        return { status: 200, body: toFulfillmentDetailDto(response.body as FulfillmentOrder) };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/fulfillments/:fulfillmentOrderId/webhook",
      version: 1,
      permission: "fulfillment:record_webhook",
      summary: "Record a carrier webhook (replay-safe)",
      schema: { params: fulfillmentOrderIdParams, body: recordWebhookBody },
      handle: ({ params, body, context }) =>
        admin.fulfillment.recordWebhook(context.principal, {
          fulfillmentOrderId: params.fulfillmentOrderId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
  ] as readonly RouteDefinition[];
}
