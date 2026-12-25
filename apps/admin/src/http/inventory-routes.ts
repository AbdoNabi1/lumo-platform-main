import { defineRoute, type RouteDefinition } from "@platform/http";
import {
  STOCK_ADJUSTMENT_REASONS,
  STOCK_NOTE_MAX_LENGTH,
  STOCK_QUANTITY_MAX,
  type AdjustInventoryInput,
  type InventoryAdjustmentEntry,
  type ListStockLevelsOutput,
  type ReceiveStockInput,
  type StockAdjustmentKind,
  type StockAdjustmentReason,
  type StockProductStatus,
  type TransferStockInput,
  type VariantStockRow,
} from "@platform/inventory";
import type { ResolvedImage } from "@platform/media";
import type { Paginated } from "@platform/types";
import { isDomainError, logger, toErrorEnvelope, type DomainError } from "@platform/utils";
import { ACTOR_LABELS_UNAVAILABLE } from "../interfaces/actor-label-reader";
import { z } from "zod";
import type { WiredAdmin } from "../composition";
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

// ---------------------------------------------------------------------------------------------------------------
// Wave 3a-2 / T3-C — the two inventory READ routes (`inventory:read` only; no products permission).
// ---------------------------------------------------------------------------------------------------------------

export const stockLevelsQuery = z.object({
  first: z.coerce.number().int().min(1).max(100).optional(),
  /** Keyset cursor = the last emitted VARIANT id; a malformed one is a 422. */
  after: z.string().uuid().optional(),
  query: z.string().trim().min(1).max(100).optional(),
  warehouseId: z.string().min(1).optional(),
  /** The web sends `tracked=true` or omits it. */
  tracked: z.enum(["true", "false"]).optional(),
});

export const inventoryAdjustmentsQuery = z
  .object({
    productId: z.string().min(1).optional(),
    variantId: z.string().min(1).optional(),
    warehouseId: z.string().min(1).optional(),
    first: z.coerce.number().int().min(1).max(100).optional(),
    /** History cursor; a malformed one is a 422 from the use case. */
    after: z.string().min(1).max(200).optional(),
    /** Opt-in to the system `order_shipment` rows (wave 3b-1b); absent ≡ `false`, i.e. what older clients get. */
    includeOrderShipments: z.enum(["true", "false"]).optional(),
    /**
     * Opt-in to the system `order_return` rows (wave 3b-1b-3), INDEPENDENT of `includeOrderShipments`; absent ≡ `false`.
     * An older API strips this unknown key (zod objects strip), so a newer web against it simply gets no return rows.
     */
    includeOrderReturns: z.enum(["true", "false"]).optional(),
    /** Opt-in to the system `order_refund` rows (wave 3b-2b-2), independent of the other two; absent ≡ `false`. */
    includeOrderRefunds: z.enum(["true", "false"]).optional(),
  })
  .superRefine((query, ctx) => {
    if (query.variantId !== undefined && query.productId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["productId"],
        message: "productId is required with variantId",
      });
    }
  });

export interface StockLevelCellDto {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}
export interface StockTotalsDto {
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}
export interface VariantStockRowDto {
  readonly productId: string;
  readonly variantId: string;
  readonly productTitle: string;
  readonly variantTitle: string | null;
  readonly sku: string;
  /** The first resolvable of the variant's own image, then the product's, else null. */
  readonly imageUrl: string | null;
  readonly tracksInventory: boolean;
  readonly inventoryPolicy: "deny" | "continue";
  readonly productStatus: StockProductStatus;
  readonly levels: readonly StockLevelCellDto[];
  readonly totals: StockTotalsDto | null;
}
export interface UnassignedStockLevelDto {
  readonly itemId: string;
  readonly productId: string;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}
export interface StockLocationDto {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "inactive";
}
export interface StockLevelsResponseDto {
  readonly items: readonly VariantStockRowDto[];
  readonly unassignedLevels: readonly UnassignedStockLevelDto[];
  readonly locations: readonly StockLocationDto[];
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
}

export interface InventoryAdjustmentDto {
  readonly id: string;
  /** ISO-8601. */
  readonly createdAt: string;
  readonly kind: StockAdjustmentKind;
  readonly reason: StockAdjustmentReason;
  readonly delta: number;
  readonly onHandAfter: number;
  readonly reservedAfter: number;
  readonly warehouseId: string;
  readonly productId: string;
  readonly variantId: string | null;
  readonly note: string | null;
  /** Display name of the staff member; null ⇒ the UI shows the localized "Staff". Never an id or an email. */
  readonly actorLabel: string | null;
  /**
   * `order_shipment` rows only (wave 3b-1b): the order and the fulfilment whose dispatch took the stock, and the
   * order's number when it still resolves in this tenant. Each is OMITTED (never null) when unknown, so a client
   * that does not know them is unaffected and a client that does tolerates an API that never sends them.
   */
  readonly orderRef?: string;
  readonly fulfillmentOrderId?: string;
  /**
   * `order_return` rows only (wave 3b-1b-3): the order whose return was restocked (`orderRef`, `orderNumber` as above)
   * and the return request that put the units back. OMITTED (never null) on every other kind. The actor is the staff
   * member who accepted the return (`actorLabel`).
   */
  readonly returnRequestId?: string;
  /** `order_refund` rows only (wave 3b-2b-2): the refund that put the units back. OMITTED on every other kind. */
  readonly refundRequestId?: string;
  readonly orderNumber?: string;
}
export interface InventoryAdjustmentsResponseDto {
  readonly items: readonly InventoryAdjustmentDto[];
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
}

export function toVariantStockRowDto(
  row: VariantStockRow,
  images: ReadonlyMap<string, ResolvedImage>,
): VariantStockRowDto {
  const imageId = row.imageAssetCandidates.find((candidate) => images.has(candidate));
  return {
    productId: row.productId,
    variantId: row.variantId,
    productTitle: row.productTitle,
    variantTitle: row.variantTitle,
    sku: row.sku,
    imageUrl: imageId === undefined ? null : (images.get(imageId)?.url ?? null),
    tracksInventory: row.tracksInventory,
    inventoryPolicy: row.inventoryPolicy,
    productStatus: row.productStatus,
    levels: row.levels.map((cell) => ({
      itemId: cell.itemId,
      warehouseId: cell.warehouseId,
      onHand: cell.onHand,
      reserved: cell.reserved,
      available: cell.available,
    })),
    totals:
      row.totals === null
        ? null
        : {
            onHand: row.totals.onHand,
            reserved: row.totals.reserved,
            available: row.totals.available,
          },
  };
}

export function toAdjustmentDto(
  entry: InventoryAdjustmentEntry,
  labels: ReadonlyMap<string, string>,
  orderNumbers: ReadonlyMap<string, string> = new Map(),
): InventoryAdjustmentDto {
  const orderNumber =
    entry.orderRef === undefined || entry.orderRef === null
      ? undefined
      : orderNumbers.get(entry.orderRef);
  return {
    id: entry.id,
    createdAt: entry.createdAt.toISOString(),
    kind: entry.kind,
    reason: entry.reason,
    delta: entry.delta,
    onHandAfter: entry.onHandAfter,
    reservedAfter: entry.reservedAfter,
    warehouseId: entry.warehouseId,
    productId: entry.productRef,
    variantId: entry.variantRef,
    note: entry.note,
    actorLabel: entry.actorId === null ? null : (labels.get(entry.actorId) ?? null),
    ...(entry.orderRef != null ? { orderRef: entry.orderRef } : {}),
    ...(entry.fulfillmentOrderId != null ? { fulfillmentOrderId: entry.fulfillmentOrderId } : {}),
    ...(entry.returnRequestId != null ? { returnRequestId: entry.returnRequestId } : {}),
    ...(entry.refundRequestId != null ? { refundRequestId: entry.refundRequestId } : {}),
    ...(orderNumber !== undefined ? { orderNumber } : {}),
  };
}

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** ONE batched, tenant-scoped media read for the whole page; a failure only costs the pictures. */
async function resolvePageImages(
  admin: Pick<WiredAdmin, "mediaImages">,
  tenantId: string,
  rows: readonly VariantStockRow[],
): Promise<ReadonlyMap<string, ResolvedImage>> {
  const ids = new Set<string>();
  for (const row of rows) for (const candidate of row.imageAssetCandidates) ids.add(candidate);
  if (ids.size === 0) return new Map();
  try {
    return await admin.mediaImages.execute({ ids: [...ids], tenantId });
  } catch (error) {
    logger.warn("stock level images unavailable", { tenantId, error: describeError(error) });
    return new Map();
  }
}

/** ONE batched actor-label lookup per history page; a failure only costs the names (the UI shows "Staff"). */
async function resolveActorLabels(
  admin: Pick<WiredAdmin, "actorLabels">,
  tenantId: string,
  entries: readonly InventoryAdjustmentEntry[],
): Promise<ReadonlyMap<string, string>> {
  const ids = [
    ...new Set(entries.flatMap((entry) => (entry.actorId === null ? [] : [entry.actorId]))),
  ];
  if (ids.length === 0) return new Map();
  try {
    return await admin.actorLabels.labels(tenantId, ids);
  } catch {
    logger.warn("stock history actor labels unavailable", {
      tenantId,
      code: ACTOR_LABELS_UNAVAILABLE,
    });
    return new Map();
  }
}

const ORDER_KINDS: ReadonlySet<StockAdjustmentKind> = new Set([
  "order_shipment",
  "order_return",
  "order_refund",
]);

/**
 * ONE batched, tenant-scoped order-number lookup per history page, only for the system rows that name an order. A failure only costs the numbers (the UI then shows "Shipped" without number or link) — never a guess.
 */
async function resolveOrderNumbers(
  admin: Pick<WiredAdmin, "orderNumbers">,
  tenantId: string,
  entries: readonly InventoryAdjustmentEntry[],
): Promise<ReadonlyMap<string, string>> {
  const ids = [
    ...new Set(
      entries.flatMap((entry) =>
        ORDER_KINDS.has(entry.kind) && entry.orderRef != null ? [entry.orderRef] : [],
      ),
    ),
  ];
  if (ids.length === 0) return new Map();
  try {
    return await admin.orderNumbers.numbers(tenantId, ids);
  } catch (error) {
    logger.warn("stock history order numbers unavailable", {
      tenantId,
      error: describeError(error),
    });
    return new Map();
  }
}

/** `GET /inventory/levels` and `GET /inventory/adjustments`: both `inventory:read` only, version 1, not idempotent. */
export function inventoryReadRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "GET",
      path: "/inventory/levels",
      version: 1,
      permission: "inventory:read",
      summary: "List variants with their stock per location (the Inventory page)",
      schema: { querystring: stockLevelsQuery },
      handle: async ({ query, context }): Promise<AdminResponse> => {
        const response = await admin.inventory.listStockLevels(context.principal, {
          tenantId: context.tenantId,
          ...(query.first !== undefined ? { first: query.first } : {}),
          ...(query.after !== undefined ? { after: query.after } : {}),
          ...(query.query !== undefined ? { query: query.query } : {}),
          ...(query.warehouseId !== undefined ? { warehouseId: query.warehouseId } : {}),
          ...(query.tracked !== undefined ? { tracked: query.tracked === "true" } : {}),
        });
        if (response.status !== 200) return response;
        const page = response.body as ListStockLevelsOutput;
        const images = await resolvePageImages(admin, context.tenantId, page.items);
        const body: StockLevelsResponseDto = {
          items: page.items.map((row) => toVariantStockRowDto(row, images)),
          unassignedLevels: page.unassignedLevels.map((level) => ({
            itemId: level.itemId,
            productId: level.productId,
            warehouseId: level.warehouseId,
            onHand: level.onHand,
            reserved: level.reserved,
            available: level.available,
          })),
          locations: page.locations.map((location) => ({
            id: location.id,
            name: location.name,
            status: location.status,
          })),
          pageInfo: page.pageInfo,
        };
        return { status: 200, body };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/inventory/adjustments",
      version: 1,
      permission: "inventory:read",
      summary: "List the staff stock history, newest first",
      schema: { querystring: inventoryAdjustmentsQuery },
      handle: async ({ query, context }): Promise<AdminResponse> => {
        const response = await admin.inventory.listAdjustments(context.principal, {
          tenantId: context.tenantId,
          ...(query.productId !== undefined ? { productId: query.productId } : {}),
          ...(query.variantId !== undefined ? { variantId: query.variantId } : {}),
          ...(query.warehouseId !== undefined ? { warehouseId: query.warehouseId } : {}),
          ...(query.first !== undefined ? { first: query.first } : {}),
          ...(query.after !== undefined ? { after: query.after } : {}),
          ...(query.includeOrderShipments !== undefined
            ? { includeOrderShipments: query.includeOrderShipments === "true" }
            : {}),
          ...(query.includeOrderReturns !== undefined
            ? { includeOrderReturns: query.includeOrderReturns === "true" }
            : {}),
          ...(query.includeOrderRefunds !== undefined
            ? { includeOrderRefunds: query.includeOrderRefunds === "true" }
            : {}),
        });
        if (response.status !== 200) return response;
        const page = response.body as Paginated<InventoryAdjustmentEntry>;
        const labels = await resolveActorLabels(admin, context.tenantId, page.items);
        const orderNumbers = await resolveOrderNumbers(admin, context.tenantId, page.items);
        const body: InventoryAdjustmentsResponseDto = {
          items: page.items.map((entry) => toAdjustmentDto(entry, labels, orderNumbers)),
          pageInfo: page.pageInfo,
        };
        return { status: 200, body };
      },
    }),
  ];
}
