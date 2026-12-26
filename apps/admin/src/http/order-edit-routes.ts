import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import {
  type CustomDiscountTerms,
  isCustomDiscountTerms,
  MAX_ORDER_EDIT_LINES,
  MAX_ORDER_EDIT_QUANTITY,
  ORDER_EDIT_REASON_MAX,
} from "@platform/orders";
import type { WiredAdmin } from "../composition";
import { uncached } from "./uncached-response";

/** The amounts live in INT4 columns. */
const amount = z.number().int().min(0).max(2_147_483_647);
const quantity = z.number().int().max(MAX_ORDER_EDIT_QUANTITY);

const changes = {
  lines: z
    .array(z.object({ orderItemId: z.string().uuid(), quantity: quantity.min(0) }).strict())
    .max(MAX_ORDER_EDIT_LINES),
  add: z
    .array(
      z
        .object({
          productId: z.string().uuid(),
          variantId: z.string().uuid(),
          quantity: quantity.min(1),
        })
        .strict(),
    )
    .max(MAX_ORDER_EDIT_LINES),
  shippingMinor: amount.optional(),
  /** The custom discount: absent keeps the present one, `null` removes it. The domain says what terms are valid. */
  discount: z
    .object({
      valueType: z.enum(["fixed", "percentage"]),
      value: z.number(),
      reason: z.string().trim().nullish(),
    })
    .strict()
    .refine(
      (terms) => isCustomDiscountTerms({ ...terms, reason: terms.reason ?? null }),
      "a whole amount or percentage in range, and a short reason",
    )
    .nullable()
    .optional(),
};

/** The body's discount as the domain reads it: a reason that was not sent is none. */
const discountOf = (
  discount:
    | {
        readonly valueType: CustomDiscountTerms["valueType"];
        readonly value: number;
        readonly reason?: string | null | undefined;
      }
    | null
    | undefined,
): CustomDiscountTerms | null | undefined =>
  discount ? { ...discount, reason: discount.reason ?? null } : discount;

const asksSomething = (body: {
  readonly lines: readonly unknown[];
  readonly add: readonly unknown[];
  readonly shippingMinor?: number | undefined;
  readonly discount?: unknown;
}): boolean => {
  const count = body.lines.length + body.add.length;
  return (
    count <= MAX_ORDER_EDIT_LINES &&
    (count > 0 || body.shippingMinor !== undefined || body.discount !== undefined)
  );
};
const AT_LEAST_ONE = `name one change, and at most ${MAX_ORDER_EDIT_LINES} lines`;

const previewBody = z.object(changes).strict().refine(asksSomething, AT_LEAST_ONE);
const saveBody = z
  .object({
    ...changes,
    attemptId: z.string().uuid(),
    orderVersion: z.number().int().safe().min(0),
    expectedTotalMinor: amount,
    reason: z.string().trim().min(1).max(ORDER_EDIT_REASON_MAX).optional(),
    notifyCustomer: z.boolean().optional(),
  })
  .strict()
  .refine(asksSomething, AT_LEAST_ONE);

const params = z.object({ orderId: z.string().uuid() });

export function orderEditRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/edits/preview",
      version: 1,
      permission: "orders:edit",
      summary: "What an edit of an unpaid cash order would do; stores nothing",
      schema: { params, body: previewBody },
      handle: async ({ params: { orderId }, body, context }) =>
        uncached(
          await admin.orderEdit.preview(context.principal, {
            ...body,
            discount: discountOf(body.discount),
            tenantId: context.tenantId,
            orderId,
          }),
        ),
    }),
    defineRoute({
      method: "POST",
      path: "/orders/:orderId/edits",
      version: 1,
      permission: "orders:edit",
      // Not `idempotent`: `attemptId` is stored with the edit and is what makes a repeat safe.
      summary: "Edit an unpaid cash order (safe to repeat with the same attemptId)",
      schema: { params, body: saveBody },
      handle: async ({ params: { orderId }, body, context }) =>
        uncached(
          await admin.orderEdit.save(context.principal, {
            ...body,
            discount: discountOf(body.discount),
            reason: body.reason ?? null,
            tenantId: context.tenantId,
            orderId,
          }),
        ),
    }),
  ];
}
