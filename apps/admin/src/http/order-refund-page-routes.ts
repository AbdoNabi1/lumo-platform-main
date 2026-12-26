import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import {
  recordedLineDiscounts,
  REFUND_LINE_SOURCES,
  REFUND_REASON_MAX,
  type Order,
} from "@platform/orders";
import type { PaymentIntent } from "@platform/payments";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";
import type { RefundPageFacts } from "../interfaces/order-refund-page.admin-controller";
import { unconfirmedRefundOf, type UnconfirmedRefundDto } from "./order-refund-dto";
import { uncached } from "./uncached-response";

/** The page shows its form only for a version it knows; an older API has no such route at all. */
export const REFUND_UI_VERSION = "w3b2b";

const orderIdParams = z.object({ orderId: z.string().min(1) });
const minor = z.number().int().safe();
const refundPageBody = z
  .object({
    attemptId: z.string().uuid(),
    amountMinor: minor.min(1),
    currency: z.string().length(3),
    shippingMinor: minor.min(0),
    lines: z
      .array(
        z
          .object({
            orderItemId: z.string().uuid(),
            from: z.enum(REFUND_LINE_SOURCES),
            quantity: minor.min(1),
            /** The stock row these units go back to; absent: they are not put back. */
            restockItemId: z.string().uuid().optional(),
          })
          .strict(),
      )
      .max(250)
      .refine(
        (lines) =>
          new Set(lines.map((line) => `${line.orderItemId.toLowerCase()} ${line.from}`)).size ===
          lines.length,
        "each line may appear once per group",
      ),
    reason: z.string().trim().min(1).max(REFUND_REASON_MAX).optional(),
    notifyCustomer: z.boolean(),
  })
  .strict();

/** Everything the refund page needs, in one read. */
export interface RefundPageDto {
  readonly refundUiVersion: typeof REFUND_UI_VERSION;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly currency: string;
  /** `null`: no linked payment. */
  readonly provider: string | null;
  readonly refundableMinor: number;
  readonly canRefund: boolean;
  readonly unconfirmedRefund?: UnconfirmedRefundDto;
  /**
   * What each line cost is a suggestion: the order has a discount it did not record line by line, or a tax
   * was added on top.
   */
  readonly estimated: boolean;
  readonly shipping: RefundPageFacts["shipping"];
  readonly lines: RefundPageFacts["lines"];
}

/** A discount that has to be shared over the lines, because the order did not record it on each. */
function sharesDiscount(order: Order): boolean {
  const discountMinor = order.totals?.discountMinor ?? 0;
  if (discountMinor <= 0) return false;
  const lines = order.items.map((item) => ({
    unitPriceMinor: item.snapshot.unitPrice.amountMinor,
    quantity: item.quantity,
    discountMinor: item.discountMinor,
  }));
  return recordedLineDiscounts(lines, discountMinor) === null;
}

function toRefundPageDto(facts: RefundPageFacts, now: Date): RefundPageDto {
  const { order, refundableMinor } = facts;
  // The controller reads only a part of the intent; it IS the whole entity.
  const intent = facts.intent as PaymentIntent | undefined;
  const unconfirmedRefund = intent === undefined ? undefined : unconfirmedRefundOf(intent, now);
  const { totals } = order;
  return {
    refundUiVersion: REFUND_UI_VERSION,
    orderId: order.id.toString(),
    orderNumber: order.orderNumber.value,
    currency: order.currency,
    provider: intent?.provider ?? null,
    refundableMinor,
    canRefund: refundableMinor > 0,
    ...(unconfirmedRefund === undefined ? {} : { unconfirmedRefund }),
    estimated:
      sharesDiscount(order) || ((totals?.taxMinor ?? 0) > 0 && totals?.taxIncluded !== true),
    shipping: facts.shipping,
    lines: facts.lines,
  };
}

export function orderRefundPageRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "GET",
      path: "/orders/:orderId/refund-context",
      version: 1,
      permission: "orders:read",
      summary: "What can be refunded on an order: units, shipping and money",
      schema: { params: orderIdParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.orderRefundPage.context(context.principal, {
          tenantId: context.tenantId,
          orderId: params.orderId,
        });
        if (response.status !== 200) return uncached(response);
        const dto = toRefundPageDto(response.body as RefundPageFacts, admin.orderRefundPage.now());
        return uncached({ status: 200, body: dto });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/refunds",
      version: 1,
      permission: "orders:refund",
      // Not `idempotent`: a stored answer would hide what became of an unconfirmed refund. `attemptId` is what
      // makes a repeat safe. A path of its own: an older API answers 404 instead of refunding the whole balance.
      summary:
        "Refund chosen units, shipping or an amount (safe to repeat with the same attemptId)",
      schema: { params: orderIdParams, body: refundPageBody },
      handle: ({ params, body, context }) =>
        admin.orderRefundPage.refund(context.principal, {
          ...body,
          reason: body.reason ?? null,
          tenantId: context.tenantId,
          orderId: params.orderId,
        }),
    }),
  ];
}
