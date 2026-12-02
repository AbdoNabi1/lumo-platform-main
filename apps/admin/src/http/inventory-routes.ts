import {
  STOCK_ADJUSTMENT_REASONS,
  STOCK_NOTE_MAX_LENGTH,
  STOCK_QUANTITY_MAX,
  type AdjustInventoryInput,
  type ReceiveStockInput,
  type TransferStockInput,
} from "@platform/inventory";
import { isDomainError, toErrorEnvelope, type DomainError } from "@platform/utils";
import { z } from "zod";
import type { AdminResponse } from "../interfaces/admin-response";
import type {
  StockTarget,
  StockTargetInput,
  StockTargetValidator,
} from "../interfaces/stock-target-validator";

/**
 * Wave 3a-2 / T2: the staff stock write contracts (receive, adjust, transfer) shared by the route table and its
 * tests. Bodies are STRICT: an unknown key (`mode`, `tenantId`, `actorId`, anything else) is a 422, never silently
 * stripped — the tenant comes from the request context and the actor from the authenticated principal only.
 */

const stockReason = z.enum(STOCK_ADJUSTMENT_REASONS);
const stockMeta = {
  reason: stockReason.optional(),
  note: z.string().max(STOCK_NOTE_MAX_LENGTH).optional(),
};
const absoluteQuantity = z.number().int().min(0).max(STOCK_QUANTITY_MAX);

export const receiveStockBody = z
  .object({
    productId: z.string().min(1),
    variantId: z.string().min(1).optional(),
    warehouseId: z.string().min(1),
    quantity: z.number().int().positive().max(STOCK_QUANTITY_MAX),
    ...stockMeta,
  })
  .strict();

/** Strict XOR of numeric quantity fields WITHOUT a `mode` property: exactly one of onHand, available or delta. */
export const adjustInventoryBody = z
  .object({
    productId: z.string().min(1),
    variantId: z.string().min(1).optional(),
    warehouseId: z.string().min(1),
    onHand: absoluteQuantity.optional(),
    available: absoluteQuantity.optional(),
    /** Signed; 0 is accepted (a no-op, A2.2). */
    delta: z.number().int().min(-STOCK_QUANTITY_MAX).max(STOCK_QUANTITY_MAX).optional(),
    ...stockMeta,
  })
  .strict()
  .superRefine((body, ctx) => {
    const present = (["onHand", "available", "delta"] as const).filter(
      (key) => body[key] !== undefined,
    );
    if (present.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: [present[1] ?? "onHand"],
        message: "Send exactly one of onHand, available or delta",
      });
    }
  });

export const transferStockBody = z
  .object({
    productId: z.string().min(1),
    variantId: z.string().min(1).optional(),
    sourceWarehouseId: z.string().min(1),
    destinationWarehouseId: z.string().min(1),
    quantity: z.number().int().positive().max(STOCK_QUANTITY_MAX),
    ...stockMeta,
  })
  .strict();

export type ReceiveStockBody = z.infer<typeof receiveStockBody>;
export type AdjustInventoryBody = z.infer<typeof adjustInventoryBody>;
export type TransferStockBody = z.infer<typeof transferStockBody>;

/** What a handler adds to a validated body: the tenant and actor from the request, the validated target. */
interface WriteContext {
  readonly tenantId: string;
  readonly actorId: string;
  readonly target: StockTarget;
}

function metaOf(body: { readonly reason?: string; readonly note?: string }) {
  return {
    ...(body.reason !== undefined ? { reason: body.reason as ReceiveStockInput["reason"] } : {}),
    ...(body.note !== undefined ? { note: body.note } : {}),
  };
}

/**
 * Maps the XOR body to the use case's discriminated input: the single present key picks the mode. `variantId` and
 * `productHasSingleVariant` come from the validated target, `actorId` is set LAST so nothing in the body can
 * override it, and the tenant comes from the context.
 */
export function toAdjustInput(body: AdjustInventoryBody, ctx: WriteContext): AdjustInventoryInput {
  const common = {
    tenantId: ctx.tenantId,
    productId: ctx.target.productId,
    variantId: ctx.target.variantId,
    warehouseId: ctx.target.warehouseId,
    productHasSingleVariant: ctx.target.productHasSingleVariant,
    ...metaOf(body),
  };
  const withActor = { ...common, actorId: ctx.actorId };
  if (body.onHand !== undefined) return { ...withActor, mode: "onHand", onHand: body.onHand };
  if (body.available !== undefined) {
    return { ...withActor, mode: "available", available: body.available };
  }
  // the schema guarantees exactly one quantity; a missing delta here is a programmer error
  return { ...withActor, mode: "delta", delta: body.delta ?? 0 };
}

export function toReceiveInput(body: ReceiveStockBody, ctx: WriteContext): ReceiveStockInput {
  return {
    tenantId: ctx.tenantId,
    productId: ctx.target.productId,
    variantId: ctx.target.variantId,
    warehouseId: ctx.target.warehouseId,
    productHasSingleVariant: ctx.target.productHasSingleVariant,
    quantity: body.quantity,
    ...metaOf(body),
    actorId: ctx.actorId,
  };
}

export function toTransferInput(
  body: TransferStockBody,
  ctx: Omit<WriteContext, "target"> & { readonly target: StockTarget },
): TransferStockInput {
  return {
    tenantId: ctx.tenantId,
    productId: ctx.target.productId,
    variantId: ctx.target.variantId,
    sourceWarehouseId: body.sourceWarehouseId,
    destinationWarehouseId: body.destinationWarehouseId,
    productHasSingleVariant: ctx.target.productHasSingleVariant,
    quantity: body.quantity,
    ...metaOf(body),
    actorId: ctx.actorId,
  };
}

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  VALIDATION: 422,
  NOT_FOUND: 404,
  CONFLICT: 409,
  CONCURRENCY: 409,
  BUSINESS_RULE: 409,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
};

/** The error → response mapping of `INV/interfaces/presenter.ts`, for refusals raised before the use case runs. */
export function refusalResponse(error: DomainError): AdminResponse {
  return { status: STATUS_BY_CODE[error.code] ?? 422, body: toErrorEnvelope(error) };
}

export type TargetOutcome =
  | { readonly ok: true; readonly target: StockTarget }
  | { readonly ok: false; readonly response: AdminResponse };

/**
 * Validates the target BEFORE any stock is touched (A2.4). A domain refusal becomes its response; anything else
 * (a failing lookup) propagates as the 500 it is.
 */
export async function resolveStockTarget(
  validator: StockTargetValidator,
  tenantId: string,
  input: StockTargetInput,
): Promise<TargetOutcome> {
  try {
    return { ok: true, target: await validator.assertWritable(tenantId, input) };
  } catch (error) {
    if (isDomainError(error)) return { ok: false, response: refusalResponse(error) };
    throw error;
  }
}
