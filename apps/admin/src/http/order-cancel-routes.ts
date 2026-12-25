import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import { CANCEL_NOTE_MAX, CANCEL_REASONS } from "@platform/orders";
import type { WiredAdmin } from "../composition";
import { CANCEL_REFUND_CHOICES } from "../interfaces/order-cancel.admin-controller";

const cancelBody = z
  .object({
    attemptId: z.string().uuid(),
    reason: z.enum(CANCEL_REASONS),
    note: z.string().trim().min(1).max(CANCEL_NOTE_MAX).optional(),
    notifyCustomer: z.boolean(),
    refund: z.enum(CANCEL_REFUND_CHOICES),
    expectedRefundMinor: z.number().int().safe().min(1).optional(),
  })
  .strict()
  .refine(
    (body) => (body.refund === "now") === (body.expectedRefundMinor !== undefined),
    "expectedRefundMinor goes with refund now",
  );

export function orderCancelRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/cancel",
      version: 1,
      permission: "orders:cancel",
      // Not `idempotent`: a stored answer would hide what became of an unconfirmed refund. `attemptId` is what makes a
      // repeat safe.
      summary:
        "Cancel an order, and return its money if asked (safe to repeat with the same attemptId)",
      schema: { params: z.object({ orderId: z.string().uuid() }), body: cancelBody },
      handle: ({ params, body, context }) =>
        admin.orderCancel.cancel(context.principal, {
          ...body,
          note: body.note ?? null,
          tenantId: context.tenantId,
          orderId: params.orderId,
        }),
    }),
  ];
}
