import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import { logger } from "@platform/utils";
import { ACTOR_LABELS_UNAVAILABLE } from "../interfaces/actor-label-reader";
import {
  canonicalRef,
  type AcceptDecisionOutput,
  type AcceptPreviewDto,
  type ReturnListResult,
  type ReturnRequest,
} from "@platform/returns";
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
const acceptDecisionBody = z.object({
  items: z
    .array(
      z.object({
        orderItemRef: z.string().min(1),
        disposition: z.enum(["restock", "discard", "refurbish", "return_to_vendor"]),
        // the stock row the staff member chose when more than one location can take the units back
        itemId: z.string().uuid().optional(),
      }),
    )
    .min(1)
    .max(100),
  expectedVersion: z.number().int().min(0).optional(),
});
/** `withoutRefund` closes a return whose decided refund was never paid; it always comes with a reason. */
const advanceBody = z
  .object({
    toStatus: z.string().min(1),
    withoutRefund: z.literal(true).optional(),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .refine((body) => (body.withoutRefund === undefined) === (body.note === undefined), {
    message: "withoutRefund and note go together",
    path: ["note"],
  });
const resolutionBody = z.object({
  outcome: z.enum(["refund", "replacement", "repair"]),
  amountMinor: z.number().int().positive().optional(),
  currency: z.string().length(3).optional(),
});
/** No body, or staff's word that an earlier unproven failure paid nothing. Never an amount: it is the decided one. */
const finishRefundBody = z
  .object({
    previousNotPaid: z.literal(true).optional(),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine((body) => (body.previousNotPaid === undefined) === (body.note === undefined), {
    message: "previousNotPaid and note go together",
    path: ["note"],
  })
  .optional();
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
      readonly actorLabel?: string;
    } | null;
    /** Additive (T3b): what the stored accept decision did with this line; `null` when no decision is stored. */
    readonly outcome: ReturnLineStockDto | null;
  }[];
  /** True when any stored inspection history is ambiguous (a line in `review` or an entry naming no line). */
  readonly inspectionReview: boolean;
  /** Additive (T2b): the stored receipt evidence; `manual` alone can back a restock. */
  readonly receipt: {
    readonly kind: "manual" | "legacy_staff_receipt";
    readonly actorId: string;
    readonly receivedAt: string;
    readonly note: string | null;
    readonly actorLabel?: string;
  } | null;
  /** `missing` = past rma_generated with no stored receipt (a legacy bypass): re-attestation is required. */
  readonly receiptEvidence: "recorded" | "missing" | "not_applicable";
  readonly rejection: {
    readonly actorId: string;
    readonly decidedAt: string;
    readonly note: string | null;
    readonly actorLabel?: string;
  } | null;
  readonly rmaNumber: string | null;
  readonly approved: boolean | null;
  readonly approvalNote: string | null;
  readonly refundOutcome: string | null;
  readonly refundAmountMinor: number | null;
  readonly refundCurrency: string | null;
  /**
   * Additive (wave 3b-2a), on the plural read only: what became of the decided refund, and the payment that holds it.
   * Absent = no refund was decided, or Payments could not be read; absence never means "not started".
   */
  readonly refundSettlement?: ReturnListResult["refunds"][string]["settlement"];
  readonly refundPaymentIntentId?: string | null;
  /**
   * Additive (T3b): present ONLY while the return is `inspection_completed` — the candidates and advisory facts shown
   * before the irreversible accept. `{ unavailable: true }` when it was not or could not be read, never an empty answer.
   */
  readonly acceptPreview?: AcceptPreviewDto | { readonly unavailable: true };
  /**
   * Additive (T3b): who accepted and when, so the result survives a reload. The submitted intent is never projected.
   * `null` = no stored decision (not accepted, or accepted before decisions were recorded).
   */
  readonly acceptDecision: {
    readonly actorId: string;
    readonly decidedAt: string;
    readonly actorLabel?: string;
  } | null;
}

type AcceptLine = AcceptDecisionOutput["lines"][number];

/** The stock result of one accepted line, as stored; the same numbers the accept answer carried. */
export type ReturnLineStockDto = Pick<
  AcceptLine,
  "requestedQuantity" | "appliedQuantity" | "outcome" | "itemId" | "warehouseId"
> & { readonly shortfall: number };

/** `requested − applied` of a restock line (L-A6); 0 for a line that asked for no stock. */
function shortfallOf(line: AcceptLine): number {
  return line.disposition === "restock" ? line.requestedQuantity - line.appliedQuantity : 0;
}

/** The accept answer, fresh or replayed, with the units a restock did not put back stated per line. */
export interface AcceptDecisionDto {
  readonly returnId: string;
  readonly status: string;
  readonly version: number;
  readonly replay: boolean;
  readonly lines: readonly (AcceptDecisionOutput["lines"][number] & {
    /** `requested − applied` of a restock line (L-A6); 0 for a line that asked for no stock. */
    readonly shortfall: number;
  })[];
}

function toAcceptDecisionDto(output: AcceptDecisionOutput): AcceptDecisionDto {
  return {
    returnId: output.returnId,
    status: output.status,
    version: output.version,
    replay: output.replay,
    lines: output.lines.map((line) => ({
      orderItemRef: line.orderItemRef,
      disposition: line.disposition,
      requestedQuantity: line.requestedQuantity,
      appliedQuantity: line.appliedQuantity,
      shortfall: shortfallOf(line),
      outcome: line.outcome,
      itemId: line.itemId,
      warehouseId: line.warehouseId,
    })),
  };
}

const BEFORE_RECEIPT = new Set(["requested", "approved", "rejected", "rma_generated"]);

/**
 * Additive (T4b-2): `actorLabel` beside an actor id, on the plural read only. It is a name to show, never an email or a
 * role; an id with no such name keeps no label.
 */
type StaffNames = ReadonlyMap<string, string>;

function labelled(names: StaffNames, actorId: string | null) {
  const actorLabel = actorId === null ? undefined : names.get(actorId);
  return actorLabel === undefined ? {} : { actorLabel };
}

/** ONE batched, tenant-scoped lookup per list; a failure only costs the names. */
async function resolveStaffNames(
  admin: Pick<WiredAdmin, "actorLabels">,
  tenantId: string,
  returns: readonly ReturnRequest[],
): Promise<StaffNames> {
  const ids = [
    ...new Set(
      returns.flatMap((r) =>
        [
          r.receipt?.actorId,
          r.rejection?.actorId,
          r.acceptDecision?.actorId,
          ...r.inspectionCoverage().lines.map((line) => line.actorId),
        ].filter((id): id is string => id !== undefined && id !== ""),
      ),
    ),
  ];
  if (ids.length === 0) return new Map();
  try {
    const found = await admin.actorLabels.labels(tenantId, ids);
    return new Map(
      ids.flatMap((id) => {
        const name = found.get(id)?.trim() ?? "";
        // an invited account is called by its address until someone renames it
        return name === "" || name.includes("@") || name === id ? [] : [[id, name] as const];
      }),
    );
  } catch {
    logger.warn("return staff names unavailable", {
      tenantId,
      code: ACTOR_LABELS_UNAVAILABLE,
    });
    return new Map();
  }
}

function toReturnDetailDto(
  returnRequest: ReturnRequest,
  acceptPreviews?: ReturnListResult["acceptPreviews"],
  names: StaffNames = new Map(),
  refund?: ReturnListResult["refunds"][string],
): ReturnDetailDto {
  const receipt = returnRequest.receipt;
  const rejection = returnRequest.rejection;
  const coverage = returnRequest.inspectionCoverage();
  const decision = returnRequest.acceptDecision;
  const outcomes = new Map(
    decision?.outcomes.map((line) => [canonicalRef(line.orderItemRef), line]),
  );
  return {
    acceptDecision:
      decision === undefined
        ? null
        : {
            actorId: decision.actorId,
            decidedAt: decision.decidedAt.toISOString(),
            ...labelled(names, decision.actorId),
          },
    receipt:
      receipt === undefined
        ? null
        : {
            kind: receipt.isManual ? "manual" : "legacy_staff_receipt",
            actorId: receipt.actorId,
            ...labelled(names, receipt.actorId),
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
            ...labelled(names, rejection.actorId),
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
      const stock = outcomes.get(canonicalRef(item.orderItemRef));
      return {
        outcome:
          stock === undefined
            ? null
            : {
                requestedQuantity: stock.requestedQuantity,
                appliedQuantity: stock.appliedQuantity,
                shortfall: shortfallOf(stock),
                outcome: stock.outcome,
                itemId: stock.itemId,
                warehouseId: stock.warehouseId,
              },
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
                ...labelled(names, evidence.actorId ?? null),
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
    ...(refund === undefined
      ? {}
      : { refundSettlement: refund.settlement, refundPaymentIntentId: refund.paymentIntentId }),
    ...(returnRequest.status.value === "inspection_completed"
      ? {
          acceptPreview: acceptPreviews?.[returnRequest.id.toString()] ?? {
            unavailable: true as const,
          },
        }
      : {}),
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

function toReturnListDto(result: ReturnListResult, names: StaffNames): ReturnListDto {
  return {
    returnsUiVersion: "w3b1b3",
    orderRef: result.orderRef,
    items: result.returns.map((r) =>
      toReturnDetailDto(r, result.acceptPreviews, names, result.refunds[r.id.toString()]),
    ),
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
      path: "/returns/:returnId/accept-decision",
      version: 1,
      permission: "returns:accept",
      // Deliberately NOT transport-idempotent: that cache keys on tenant + key only, so it would replay a 200 for a
      // changed decision and pin a retryable refusal to the key. The domain owns replay (same return, same canonical
      // intent -> the stored outcomes, even after close), and the `Idempotency-Key` header is ignored.
      summary:
        "Accept the inspected items: restock or discard per line (replay-safe; needs no Idempotency-Key)",
      schema: { params: returnIdParams, body: acceptDecisionBody },
      handle: async ({ params, body, context }): Promise<AdminResponse> => {
        const response = await admin.returns.acceptDecision(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
          items: body.items.map((item) => ({
            orderItemRef: item.orderItemRef,
            disposition: item.disposition,
            ...(item.itemId === undefined ? {} : { itemId: item.itemId }),
          })),
          ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
        });
        if (response.status !== 200) {
          return response;
        }
        return { status: 200, body: toAcceptDecisionDto(response.body as AcceptDecisionOutput) };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/transitions",
      version: 1,
      permission: "returns:advance",
      // Not transport-idempotent (N12): whether it may close depends on what became of the refund by now, and the
      // response cache would answer before `payments:refund` is checked.
      summary:
        "Close a return request (withoutRefund also needs payments:refund); every other transition is a named action (409 USE_NAMED_ACTION names it)",
      schema: { params: returnIdParams, body: advanceBody },
      handle: ({ params, body, context }) =>
        admin.returns.advance(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
          toStatus: body.toStatus as Parameters<typeof admin.returns.advance>[1]["toStatus"],
          ...(body.note === undefined ? {} : { withoutRefund: { note: body.note } }),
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
        const result = response.body as ReturnListResult;
        const names = await resolveStaffNames(admin, context.tenantId, result.returns);
        return { status: 200, body: toReturnListDto(result, names) };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/resolution",
      version: 1,
      permission: "returns:resolution",
      // Deliberately NOT transport-idempotent, for any outcome: the response cache keys on tenant + key only and answers
      // before the handler, so it would skip the live `payments:refund` check and hand one caller another's answer.
      // A repeat is refused by the domain (the resolution is already decided).
      summary:
        "Decide the resolution (refund/replacement/repair) for accepted items; a refund also needs payments:refund",
      schema: { params: returnIdParams, body: resolutionBody },
      handle: ({ params, body, context }) =>
        admin.returns.resolution(context.principal, {
          returnId: params.returnId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/returns/:returnId/refund/finish",
      version: 1,
      permission: "payments:refund",
      // Not transport-idempotent: a stored answer would hide what became of an unconfirmed refund. The key of the
      // attempt, kept by Payments, is what makes a repeat safe.
      summary: "Send a decided refund that was never paid (safe to repeat; 202 = not confirmed)",
      schema: { params: returnIdParams, body: finishRefundBody },
      handle: ({ params, body, context }) =>
        admin.returns.finishRefund(context.principal, {
          returnId: params.returnId,
          tenantId: context.tenantId,
          ...(body?.note === undefined ? {} : { previousNotPaid: { note: body.note } }),
        }),
    }),
  ] as readonly RouteDefinition[];
}
