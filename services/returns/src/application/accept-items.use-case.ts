import { isDomainError } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import {
  BusinessRuleError,
  ConcurrencyError,
  type DomainError,
  NotFoundError,
  ValidationError,
} from "@platform/utils";
import { ReturnRefusalError } from "../domain/errors";
import { assessStockDecisionCapacity, canonicalRef } from "../domain/return-capacity";
import {
  AcceptDecision,
  type AcceptIntentLine,
  type ReturnLineOutcome,
} from "../domain/value-objects/accept-decision";
import { ReturnDisposition } from "../domain/value-objects/return-disposition";
import {
  ReturnStockRefusedError,
  type ReturnOrdersPort,
  type ReturnStockPort,
  type ReturnStockRequest,
  type ReturnStockRefusal,
} from "./ports";
import { requireActorId } from "./require-actor";
import {
  notifyBestEffort,
  type ReturnIdInput,
  type ReturnLifecycleDeps,
} from "./return-lifecycle.use-cases";
import { staleReturn } from "./return-stale";
import { withTransactionRetry } from "./transaction-retry";
import type { ReturnRequest } from "../domain/return-request";

export interface AcceptDecisionInput extends ReturnIdInput {
  readonly actorId: string;
  readonly expectedVersion?: number;
  readonly items: readonly {
    readonly orderItemRef: string;
    readonly disposition: string;
    readonly itemId?: string;
  }[];
}
export interface AcceptDecisionOutput {
  readonly returnId: string;
  readonly status: string;
  readonly version: number;
  readonly replay: boolean;
  readonly lines: readonly ReturnLineOutcome[];
}
export interface AcceptItemsDeps extends ReturnLifecycleDeps {
  readonly orders: ReturnOrdersPort;
  readonly stock: ReturnStockPort;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function stockRefusal(refusal: ReturnStockRefusal): ReturnRefusalError {
  const { code, ...details } = refusal;
  return new ReturnRefusalError(code, "stock decision refused", { details });
}
function validateOutcomes(
  request: ReturnStockRequest,
  outcomes: readonly ReturnLineOutcome[],
): void {
  if (!Array.isArray(outcomes) || outcomes.length !== request.lines.length)
    throw new Error("Invalid stock port outcomes");
  const seen = new Set<string>();
  const warehouses = new Map<string, string>();
  for (const outcome of outcomes as readonly ReturnLineOutcome[]) {
    if (!outcome || typeof outcome.orderItemRef !== "string")
      throw new Error("Invalid stock port outcome");
    const key = canonicalRef(outcome.orderItemRef);
    const line = request.lines.find((l) => canonicalRef(l.orderItemRef) === key);
    if (
      !line ||
      seen.has(key) ||
      outcome.disposition !== line.disposition ||
      outcome.requestedQuantity !== line.quantity ||
      !Number.isSafeInteger(outcome.appliedQuantity) ||
      outcome.appliedQuantity < 0 ||
      outcome.appliedQuantity > line.quantity ||
      !["restocked", "capped", "no_recorded_deduction", "no_stock_effect"].includes(
        outcome.outcome,
      ) ||
      (outcome.itemId !== null &&
        (typeof outcome.itemId !== "string" || !UUID.test(outcome.itemId))) ||
      (outcome.warehouseId !== null &&
        (typeof outcome.warehouseId !== "string" || !UUID.test(outcome.warehouseId))) ||
      (line.disposition !== "restock" &&
        (outcome.outcome !== "no_stock_effect" || outcome.appliedQuantity !== 0)) ||
      (line.disposition === "restock" && outcome.outcome === "no_stock_effect") ||
      (outcome.outcome === "restocked" && outcome.appliedQuantity !== line.quantity) ||
      (outcome.outcome === "capped" && outcome.appliedQuantity >= line.quantity) ||
      (outcome.outcome === "no_recorded_deduction" && outcome.appliedQuantity !== 0) ||
      (outcome.appliedQuantity > 0 && (!outcome.itemId || !outcome.warehouseId)) ||
      (outcome.itemId === null) !== (outcome.warehouseId === null) ||
      ((outcome.outcome === "no_recorded_deduction" || outcome.outcome === "no_stock_effect") &&
        (outcome.itemId !== null || outcome.warehouseId !== null)) ||
      (line.disposition === "restock" &&
        line.itemId !== null &&
        (outcome.itemId === null || canonicalRef(line.itemId) !== canonicalRef(outcome.itemId)))
    )
      throw new Error("Invalid stock port outcome");
    if (
      line &&
      line.disposition !== "restock" &&
      (outcome.itemId !== null || outcome.warehouseId !== null)
    )
      throw new Error("Invalid stock port outcome");
    if (outcome.itemId !== null && outcome.warehouseId !== null) {
      const item = canonicalRef(outcome.itemId);
      const warehouse = canonicalRef(outcome.warehouseId);
      const previous = warehouses.get(item);
      if (previous !== undefined && previous !== warehouse)
        throw new Error("Invalid stock port outcome");
      warehouses.set(item, warehouse);
    }
    seen.add(key);
  }
}
export class AcceptItems {
  constructor(private readonly deps: AcceptItemsDeps) {}
  async execute(input: AcceptDecisionInput): Promise<Result<AcceptDecisionOutput, DomainError>> {
    const actor = requireActorId(input.actorId);
    if (!actor.ok) return err(actor.error);
    if (!Array.isArray(input.items) || input.items.length === 0)
      return err(
        new ValidationError("Invalid accept decision", [
          { field: "items", message: "must not be empty" },
        ]),
      );
    const intent: AcceptIntentLine[] = [];
    const dispositions: { orderItemRef: string; disposition: ReturnDisposition }[] = [];
    const seen = new Set<string>();
    for (const [i, line] of (input.items as AcceptDecisionInput["items"]).entries()) {
      if (
        !line ||
        typeof line.orderItemRef !== "string" ||
        !UUID.test(line.orderItemRef) ||
        (line.itemId !== undefined && (typeof line.itemId !== "string" || !UUID.test(line.itemId)))
      )
        return err(
          new ValidationError("Invalid accept decision", [
            { field: `items.${i}`, message: "invalid line or location" },
          ]),
        );
      const ref = canonicalRef(line.orderItemRef);
      if (seen.has(ref))
        return err(
          new ValidationError("Invalid accept decision", [
            { field: `items.${i}`, message: "duplicate line" },
          ]),
        );
      seen.add(ref);
      const disposition = ReturnDisposition.create(line.disposition);
      if (!disposition.ok)
        return err(
          new ValidationError("Invalid accept decision", [
            { field: `items.${i}`, message: "invalid disposition" },
          ]),
        );
      intent.push({
        orderItemRef: ref,
        disposition: disposition.value.value,
        itemId: line.itemId === undefined ? null : canonicalRef(line.itemId),
      });
      dispositions.push({ orderItemRef: ref, disposition: disposition.value });
    }
    try {
      const result = await withTransactionRetry(5, () =>
        this.deps.unitOfWork.run(
          input.tenantId,
          async (
            tx,
          ): Promise<
            Result<{ output: AcceptDecisionOutput; notify?: ReturnRequest }, DomainError>
          > => {
            const peek = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
            if (peek === null) return err(new NotFoundError("Return request not found"));
            const facts = await this.deps.orders.lockAndReadInTx(peek.orderRef, input.tenantId, tx);
            if (facts === null) return err(new NotFoundError("Order not found"));
            const rr = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
            if (
              rr === null ||
              canonicalRef(rr.orderRef.trim()) !== canonicalRef(peek.orderRef.trim())
            )
              throw new ConcurrencyError("Return association changed");
            const stored = rr.acceptDecision;
            if (stored) {
              if (stored.matches(intent))
                return ok({
                  output: {
                    returnId: rr.id.toString(),
                    status: rr.status.value,
                    version: rr.version,
                    replay: true,
                    lines: stored.outcomes,
                  },
                });
              return err(
                new ReturnRefusalError(
                  "RETURN_DECISION_CONFLICT",
                  "a different decision is already recorded",
                  { details: { returnId: rr.id.toString(), stored: stored.intent } },
                ),
              );
            }
            if (
              [
                "items_accepted",
                "refund_requested",
                "replacement_requested",
                "repair_requested",
                "closed",
              ].includes(rr.status.value)
            )
              return err(
                new ReturnRefusalError(
                  "RETURN_DECISION_CONFLICT",
                  "accepted return has no durable decision",
                  { details: { returnId: rr.id.toString(), stored: null } },
                ),
              );
            if (input.expectedVersion !== undefined && input.expectedVersion !== rr.version)
              return err(staleReturn(rr, input.expectedVersion));
            if (rr.status.value !== "inspection_completed")
              return err(new BusinessRuleError("Return is not ready for acceptance"));
            try {
              rr.validateAcceptance(dispositions);
            } catch (error) {
              if (isDomainError(error)) return err(error);
              throw error;
            }
            const hasRestock = intent.some((l) => l.disposition === "restock");
            if (hasRestock) {
              const list = await this.deps.returns.listByOrderTolerant(
                facts.canonicalRef,
                input.tenantId,
                tx,
              );
              const assessment = assessStockDecisionCapacity(
                facts,
                list.returns,
                rr.id.toString(),
                { unreadable: list.unreadable },
              );
              if (!assessment.allowed)
                return err(
                  new ReturnRefusalError("RETURN_REVIEW_REQUIRED", "return capacity needs review", {
                    details: { orderRef: facts.canonicalRef, reasons: assessment.reasons },
                  }),
                );
            }
            const lines = rr.items.map((item) => {
              const selected = intent.find(
                (x) => x.orderItemRef === canonicalRef(item.orderItemRef),
              );
              const orderLine = facts.lines.find(
                (x) => canonicalRef(x.orderItemRef) === canonicalRef(item.orderItemRef),
              );
              if (
                !selected ||
                !orderLine ||
                facts.lines.filter(
                  (x) => canonicalRef(x.orderItemRef) === canonicalRef(item.orderItemRef),
                ).length !== 1 ||
                item.productRef.value !== orderLine.productRef ||
                !Number.isSafeInteger(item.quantity) ||
                item.quantity <= 0 ||
                (item.variantRef !== null && item.variantRef !== orderLine.variantRef)
              )
                throw new ReturnRefusalError(
                  "RETURN_REVIEW_REQUIRED",
                  "return line identity needs review",
                  {
                    details: {
                      orderRef: facts.canonicalRef,
                      reasons: [
                        {
                          code: "UNKNOWN_LINE",
                          returnId: rr.id.toString(),
                          orderItemRef: item.orderItemRef,
                        },
                      ],
                    },
                  },
                );
              return {
                orderItemRef: canonicalRef(item.orderItemRef),
                productRef: item.productRef.value,
                variantRef: item.variantRef ?? orderLine.variantRef,
                quantity: item.quantity,
                disposition: selected.disposition,
                itemId: selected.itemId,
              };
            });
            const request: ReturnStockRequest = {
              tenantId: input.tenantId,
              returnId: rr.id.toString(),
              orderRef: facts.canonicalRef,
              orderRefAliases: facts.orderRefAliases,
              actorId: actor.value,
              lines,
              orderLineIdentities: facts.lines.map((line) => ({
                productId: line.productRef,
                variantId: line.variantRef,
              })),
            };
            let outcomes: readonly ReturnLineOutcome[];
            if (hasRestock) {
              const stock = await this.deps.stock.apply(request, tx);
              if (!stock.ok) return err(stockRefusal(stock.refusal));
              validateOutcomes(request, stock.lines);
              outcomes = stock.lines.map((line) => ({
                ...line,
                orderItemRef: canonicalRef(line.orderItemRef),
                itemId: line.itemId === null ? null : canonicalRef(line.itemId),
                warehouseId: line.warehouseId === null ? null : canonicalRef(line.warehouseId),
              }));
            } else
              outcomes = lines.map((line) => ({
                orderItemRef: line.orderItemRef,
                disposition: line.disposition,
                requestedQuantity: line.quantity,
                appliedQuantity: 0,
                outcome: "no_stock_effect",
                itemId: null,
                warehouseId: null,
              }));
            const now = this.deps.clock.now();
            rr.acceptItems(
              dispositions,
              this.deps.idGenerator.generate(),
              now,
              AcceptDecision.create(actor.value, now, intent, outcomes),
            );
            await this.deps.returns.save(rr, input.tenantId, tx);
            return ok({
              output: {
                returnId: rr.id.toString(),
                status: rr.status.value,
                version: rr.version + 1,
                replay: false,
                lines: outcomes,
              },
              notify: rr,
            });
          },
        ),
      );
      if (!result.ok) return result;
      if (result.value.notify)
        await notifyBestEffort(this.deps, result.value.notify, input.tenantId);
      return ok(result.value.output);
    } catch (error) {
      if (error instanceof ReturnStockRefusedError) return err(error.refusal);
      if (error instanceof ReturnRefusalError) return err(error);
      throw error;
    }
  }
}
