import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import type { ReturnListResult, ReturnRequest } from "@platform/returns";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";

const createReturnRequestBody = z.object({
  orderRef: z.string().min(1),
  items: z
    .array(
      z.object({
        orderItemRef: z.string().min(1),
        // optional: the order's own product is what is stored; a supplied one must match (422 otherwise)
        productRef: z.string().min(1).optional(),
        quantity: z.number().int().safe().positive(),
        reasonCode: z.string().min(1),
        reasonNote: z.string().min(1).optional(),
      }),
    )
    .min(1)
    .max(100),
});
const returnIdParams = z.object({ returnId: z.string().min(1) });
const decisionBody = z.object({ approved: z.boolean(), note: z.string().min(1).optional() });
const rmaBody = z.object({ rmaNumber: z.string().min(1) });
/** Legacy `/receive`: staff-typed strings that are STORED as an unverified `legacy_staff_receipt`, never as evidence kind. */
const receiveBody = z.object({ source: z.string().min(1), callbackId: z.string().min(1) });
const markReceivedBody = z.object({
  note: z.string().min(1).max(500).optional(),
  expectedVersion: z.number().int().min(0).optional(),
});
// `confirmedQuantity` is REQUIRED: an old client that omits it is refused 422 rather than recording a partial inspection.
// The actor and the time are never body fields (zod strips an `actorId`/`at` an attacker adds).
const inspectionBody = z.object({
  itemRef: z.string().min(1),
  passed: z.boolean(),
  confirmedQuantity: z.number().int().safe().positive(),
  note: z.string().min(1).max(500).optional(),
  expectedVersion: z.number().int().min(0).optional(),
});
const rejectItemsBody = z.object({
  note: z.string().min(1).max(500).optional(),
  expectedVersion: z.number().int().min(0).optional(),
});
const acceptBody = z.object({
  items: z
    .array(z.object({ orderItemRef: z.string().min(1), disposition: z.string().min(1) }))
    .min(1),
});
const advanceBody = z.object({ toStatus: z.string().min(1) });
const resolutionBody = z.object({
  outcome: z.enum(["refund", "replacement", "repair"]),
  amountMinor: z.number().int().positive().optional(),
  currency: z.string().length(3).optional(),
});
const returnByOrderParams = z.object({ orderId: z.string().min(1) });

/** `ReturnRequest` (`@platform/returns`) is an `Entity` — same DTO discipline as {@link toOrderListItemDto}. */
export interface ReturnDetailDto {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  /** Additive (wave 3b-1b-3): optimistic-lock version and creation time, so a client can detect a stale view. */
  readonly version: number;
  readonly createdAt: string | null;
  readonly items: readonly {
    readonly orderItemRef: string;
    readonly productRef: string;
    /** Additive: the order line's variant snapshot (null for an order placed before variants were tracked). */
    readonly variantRef: string | null;
    readonly quantity: number;
    readonly reasonCode: string;
    readonly reasonNote: string | null;
    readonly disposition: string | null;
    /**
     * Additive (T2b): the line's inspection evidence as the domain reads it. `full` = authenticated full quantity;
     * `legacy` = a pre-wave entry still needing attestation (actor/quantity may be null); `review` = ambiguous history:
     * no result is projected (`passed` null). `null` = nothing recorded.
     */
    readonly inspection: {
      readonly state: "full" | "legacy" | "review";
      readonly passed: boolean | null;
      readonly note: string | null;
      readonly confirmedQuantity: number | null;
      readonly actorId: string | null;
      readonly at: string | null;
    } | null;
  }[];
  /** True when any stored inspection history is ambiguous (a line in `review` or an entry naming no line). */
  readonly inspectionReview: boolean;
  /** Additive (T2b): the stored receipt evidence; `manual` alone can back a restock. */
  readonly receipt: {
    readonly kind: "manual" | "legacy_staff_receipt";
    readonly actorId: string;
    readonly receivedAt: string;
    readonly note: string | null;
  } | null;
  /** `missing` = past rma_generated with no stored receipt (a legacy bypass): re-attestation is required. */
  readonly receiptEvidence: "recorded" | "missing" | "not_applicable";
  readonly rejection: {
    readonly actorId: string;
    readonly decidedAt: string;
    readonly note: string | null;
  } | null;
  readonly rmaNumber: string | null;
  readonly approved: boolean | null;
  readonly approvalNote: string | null;
  readonly refundOutcome: string | null;
  readonly refundAmountMinor: number | null;
  readonly refundCurrency: string | null;
}

const BEFORE_RECEIPT = new Set(["requested", "approved", "rejected", "rma_generated"]);

function toReturnDetailDto(returnRequest: ReturnRequest): ReturnDetailDto {
  const receipt = returnRequest.receipt;
  const rejection = returnRequest.rejection;
  const coverage = returnRequest.inspectionCoverage();
  return {
    receipt:
      receipt === undefined
        ? null
        : {
            kind: receipt.isManual ? "manual" : "legacy_staff_receipt",
            actorId: receipt.actorId,
            receivedAt: receipt.at.toISOString(),
            note: receipt.note ?? null,
          },
    receiptEvidence:
      receipt !== undefined
        ? "recorded"
        : BEFORE_RECEIPT.has(returnRequest.status.value)
          ? "not_applicable"
          : "missing",
    rejection:
      rejection === undefined
        ? null
        : {
            actorId: rejection.actorId,
            decidedAt: rejection.decidedAt.toISOString(),
            note: rejection.note ?? null,
          },
    id: returnRequest.id.toString(),
    orderRef: returnRequest.orderRef,
    status: returnRequest.status.value,
    version: returnRequest.version,
    createdAt: returnRequest.createdAt?.toISOString() ?? null,
    inspectionReview: coverage.review,
    items: returnRequest.items.map((item, index) => {
      // the domain's own reading of the history: an ambiguous line is `review` and projects NO pass/fail, never the last entry
      const evidence = coverage.lines[index];
      return {
        orderItemRef: item.orderItemRef,
        inspection:
          evidence === undefined || evidence.state === "missing"
            ? null
            : {
                state: evidence.state,
                passed: evidence.passed ?? null,
                note: evidence.note ?? null,
                confirmedQuantity: evidence.confirmedQuantity ?? null,
                actorId: evidence.actorId ?? null,
                at: evidence.at?.toISOString() ?? null,
              },
        productRef: item.productRef.value,
        variantRef: item.variantRef ?? null,
        quantity: item.quantity,
        reasonCode: item.reason.code,
        reasonNote: item.reason.note ?? null,
        disposition: item.disposition?.value ?? null,
      };
    }),
    rmaNumber: returnRequest.rmaNumber ?? null,
    approved: returnRequest.approval?.approved ?? null,
    approvalNote: returnRequest.approval?.note ?? null,
    refundOutcome: returnRequest.refundDecision?.outcome ?? null,
    refundAmountMinor: returnRequest.refundDecision?.amountMinor ?? null,
    refundCurrency: returnRequest.refundDecision?.currency ?? null,
  };
}

/**
 * The plural read: every return of an order (ascending creation) and the server-side answer to "what can still be
 * returned". `blocked` is the order-level manual-review block (the read itself stays 200); `unreadable` names stored
 * rows that could not be read; `createRefusal` is set when a NEW create would be refused for the order's own state.
 */
export interface ReturnListDto {
  readonly returnsUiVersion: "w3b1b3";
  readonly orderRef: string;
  readonly items: readonly ReturnDetailDto[];
  readonly returnable: readonly {
    readonly orderItemRef: string;
    readonly productRef: string;
    readonly variantRef: string | null;
    readonly ordered: number;
    readonly committed: number;
    readonly available: number;
    readonly blocked: boolean;
  }[];
  readonly blocked: ReturnListResult["blocked"];
  readonly unreadable: ReturnListResult["unreadable"];
  readonly createRefusal: ReturnListResult["createRefusal"];
}

function toReturnListDto(result: ReturnListResult): ReturnListDto {
  return {
    returnsUiVersion: "w3b1b3",
    orderRef: result.orderRef,
    items: result.returns.map(toReturnDetailDto),
    returnable: result.returnable.map((line) => ({
      orderItemRef: line.orderItemRef,
      productRef: line.productRef,
      variantRef: line.variantRef,
      ordered: line.ordered,
      committed: line.committed,
      available: line.available,
      blocked: line.blocked,
    })),
    blocked: result.blocked,
    unreadable: result.unreadable,
    createRefusal: result.createRefusal,
  };
}

/** Same convention as `payments-routes.ts`'s own `firstHeader` — self-contained per file, not exported. */
function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined) return undefined;
  return value[0];
}

/**
 * The Returns admin HTTP surface (Sprint 4.11 — Returns' first HTTP transport, per
 * `SPRINT_4_11_RETURNS_CORE_REPORT.md` §2: "ReturnsController + ReturnsAdminController +
 * returns-routes (8 versioned zod routes under /returns: create / decision / rma / receive /
 * inspection / accept / transitions / resolution)"). Pure delegation — zod validates the boundary,
 * the facade authorizes + audits (AdminGuard), the context owns all behavior.
 */
export function returnsRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "POST",
      path: "/returns",
      version: 1,
      permission: "returns:create",
      // Deliberately NOT `idempotent: true` (the transport response cache): that cache keys on tenant + key only and
      // pins EVERY response, so a refused 409 (capacity, review) would stay attached to the key forever and a reused key
      // with a changed body would replay a stale 201. The domain owns replay instead: the `Idempotency-Key` header is
      // stored with a digest of the request and decided under the order lock (same digest => 200 same return,
      // another digest => 409 RETURN_SUBMISSION_CONFLICT). No header = the documented legacy unkeyed create.
      summary: "Open a return request (RMA) for an order's items (optional Idempotency-Key header)",
      schema: { body: createReturnRequestBody },
      handle: ({ body, context }) => {
        const key = firstHeader(context.headers?.["idempotency-key"]);
        return admin.returns.create(context.principal, {
          ...body,
          tenantId: context.tenantId,
          ...(key === undefined || key.length === 0 ? {} : { submissionKey: key }),
        });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/decision",
      version: 1,
      permission: "returns:decision",
      idempotent: true,
      summary: "Approve or reject a return request",
      schema: { params: returnIdParams, body: decisionBody },
      handle: ({ params, body, context }) =>
        admin.returns.decision(context.principal, {
          returnId: params.returnId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/rma",
      version: 1,
      permission: "returns:rma",
      idempotent: true,
      summary: "Generate the RMA number for an approved return",
      schema: { params: returnIdParams, body: rmaBody },
      handle: ({ params, body, context }) =>
        admin.returns.rma(context.principal, {
          returnId: params.returnId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/receive",
      version: 1,
      permission: "returns:receive",
      summary:
        "LEGACY: record an unverified staff receipt (legacy_staff_receipt, never manual evidence; replay-safe by callback)",
      schema: { params: returnIdParams, body: receiveBody },
      handle: ({ params, body, context }) =>
        // the actor is the authenticated principal (injected by the facade); `source`/`callbackId` are stored as typed
        admin.returns.receive(context.principal, {
          returnId: params.returnId,
          source: body.source,
          callbackId: body.callbackId,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/mark-received",
      version: 1,
      permission: "returns:receive",
      summary:
        "Attest that the returned package arrived (manual receipt evidence; replay-safe; re-attests a legacy receipt)",
      schema: { params: returnIdParams, body: markReceivedBody },
      handle: ({ params, body, context }) =>
        admin.returns.markReceived(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
          ...(body.note === undefined ? {} : { note: body.note }),
          ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/inspection",
      version: 1,
      permission: "returns:inspection",
      summary:
        "Record one line's inspection with its full confirmed quantity (replay-safe; the last line completes the inspection)",
      schema: { params: returnIdParams, body: inspectionBody },
      handle: ({ params, body, context }) =>
        admin.returns.inspection(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
          itemRef: body.itemRef,
          passed: body.passed,
          confirmedQuantity: body.confirmedQuantity,
          ...(body.note === undefined ? {} : { note: body.note }),
          ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/reject-items",
      version: 1,
      permission: "returns:accept",
      summary: "Reject the inspected items (records who and why; no stock moves)",
      schema: { params: returnIdParams, body: rejectItemsBody },
      handle: ({ params, body, context }) =>
        admin.returns.rejectItems(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
          ...(body.note === undefined ? {} : { note: body.note }),
          ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/accept",
      version: 1,
      permission: "returns:accept",
      // Not transport-idempotent: a cached response must never pin the refusal to a key.
      summary:
        "LEGACY: always answers 409 UPDATE_REQUIRED (the old accept is gone; no state or stock change)",
      schema: { params: returnIdParams, body: acceptBody },
      handle: ({ params, context }) =>
        admin.returns.accept(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/transitions",
      version: 1,
      permission: "returns:advance",
      idempotent: true,
      summary:
        "Close a return request; every other transition is a named action (409 USE_NAMED_ACTION names it)",
      schema: { params: returnIdParams, body: advanceBody },
      handle: ({ params, body, context }) =>
        admin.returns.advance(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
          toStatus: body.toStatus as Parameters<typeof admin.returns.advance>[1]["toStatus"],
        }),
    }),
    defineRoute({
      method: "GET",
      path: "/orders/:orderId/return",
      version: 1,
      permission: "returns:read",
      summary: "Get the return request opened for an order, if any",
      schema: { params: returnByOrderParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.returns.getByOrder(context.principal, {
          tenantId: context.tenantId,
          orderRef: params.orderId,
        });
        if (response.status !== 200) {
          return response;
        }
        return { status: 200, body: toReturnDetailDto(response.body as ReturnRequest) };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/orders/:orderId/returns",
      version: 1,
      permission: "returns:read",
      summary: "List every return request opened for an order, and what is still returnable",
      schema: { params: returnByOrderParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.returns.listByOrder(context.principal, {
          tenantId: context.tenantId,
          orderRef: params.orderId,
        });
        if (response.status !== 200) {
          return response;
        }
        return { status: 200, body: toReturnListDto(response.body as ReturnListResult) };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/resolution",
      version: 1,
      permission: "returns:resolution",
      idempotent: true,
      summary: "Decide the resolution (refund/replacement/repair) for accepted items",
      schema: { params: returnIdParams, body: resolutionBody },
      handle: ({ params, body, context }) =>
        admin.returns.resolution(context.principal, {
          returnId: params.returnId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
  ] as readonly RouteDefinition[];
}
