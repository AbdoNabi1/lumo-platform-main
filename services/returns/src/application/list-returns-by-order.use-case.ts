import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, logger, NotFoundError } from "@platform/utils";
import {
  canonicalRef,
  computeReturnCapacity,
  type ReturnableLine,
  type ReviewReason,
  type UnreadableReturn,
} from "../domain/return-capacity";
import type { ReturnRequest } from "../domain/return-request";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import type {
  AcceptPreviewDto,
  PaymentsPort,
  RefundSettlement,
  ReturnOrdersPort,
  ReturnStockPort,
  TenantScopedUnitOfWork,
} from "./ports";
import { isValidAcceptPreview } from "./accept-preview-validation";
import { withTransactionRetry } from "./transaction-retry";

class PreviewReadFailed extends Error {}

export interface ListReturnsByOrderInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
  /** Authenticated principal when preview is requested; absent means unavailable. */
  readonly actorId?: string;
}

export interface ReturnListResult {
  /** The canonical order id. */
  readonly orderRef: string;
  /** Every return request of the order that could be read, ascending `(createdAt, id)`. */
  readonly returns: readonly ReturnRequest[];
  /** Rows that could not be read: named by id and stored order ref only, never guessed at, never actionable. */
  readonly unreadable: readonly UnreadableReturn[];
  /** The one server-side answer to "what can still be returned" (the same rule create enforces). */
  readonly returnable: readonly ReturnableLine[];
  /** Non-null when an earlier return needs a manual review; the read itself stays 200 ("block the order, not its read"). */
  readonly blocked: {
    readonly code: "RETURN_REVIEW_REQUIRED";
    readonly reasons: readonly ReviewReason[];
  } | null;
  /** Set when a NEW create would be refused for the order's own state; reads and replays are never suppressed. */
  readonly createRefusal: "RETURN_ORDER_NOT_SHIPPED" | null;
  readonly acceptPreviews: Readonly<
    Record<string, AcceptPreviewDto | { readonly unavailable: true }>
  >;
  /**
   * What became of the refund of every return that has one decided, by return id. A return that is missing here was not
   * or could not be read: that is NOT "not started".
   */
  readonly refunds: Readonly<
    Record<
      string,
      { readonly settlement: RefundSettlement; readonly paymentIntentId: string | null }
    >
  >;
}

export interface ListReturnsByOrderDeps {
  readonly returns: ReturnRequestRepository;
  readonly unitOfWork: TenantScopedUnitOfWork;
  readonly orders: ReturnOrdersPort;
  readonly stock?: ReturnStockPort;
  /** Absent: no refund is reported on. */
  readonly paymentsPort?: Pick<PaymentsPort, "readRefunds">;
}

type ReturnList = Omit<ReturnListResult, "refunds">;

/**
 * The plural read: every return of an order plus what is still returnable. An unknown/foreign/non-UUID order is
 * `NotFoundError`; an existing order with no returns is `ok` with `[]` and the full quantity returnable. Malformed
 * historical rows are surfaced (never dropped, never thrown away with the list) and block the order's capacity.
 */
export class ListReturnsByOrder implements UseCase<
  ListReturnsByOrderInput,
  ReturnListResult,
  DomainError
> {
  private readonly deps: ListReturnsByOrderDeps;

  constructor(deps: ListReturnsByOrderDeps) {
    this.deps = deps;
  }

  async execute(input: ListReturnsByOrderInput): Promise<Result<ReturnListResult, DomainError>> {
    const listed = await this.readWithPreview(input);
    if (!listed.ok) return listed;
    return ok({ ...listed.value, refunds: await this.readRefunds(input.tenantId, listed.value) });
  }

  private async readWithPreview(
    input: ListReturnsByOrderInput,
  ): Promise<Result<ReturnList, DomainError>> {
    try {
      return await this.read(input, true);
    } catch (error) {
      if (!(error instanceof PreviewReadFailed)) throw error;
      return this.read(input, false);
    }
  }

  /** One read for the whole order, outside the transaction; a failure only costs the answer, never the list. */
  private async readRefunds(
    tenantId: string,
    list: ReturnList,
  ): Promise<ReturnListResult["refunds"]> {
    const ids = list.returns
      .filter((rr) => rr.refundDecision?.outcome === "refund")
      .map((rr) => rr.id.toString());
    if (this.deps.paymentsPort === undefined || ids.length === 0) return {};
    try {
      const found = await this.deps.paymentsPort.readRefunds(list.orderRef, ids, tenantId);
      return Object.fromEntries(
        [...found].map(([id, { settlement, paymentIntentId }]) => [
          id,
          { settlement, paymentIntentId },
        ]),
      );
    } catch (error) {
      logger.warn("return refund settlements unavailable", {
        tenantId,
        orderRef: list.orderRef,
        error: error instanceof Error ? error.name : "UNKNOWN",
      });
      return {};
    }
  }

  private read(
    input: ListReturnsByOrderInput,
    allowPreview: boolean,
  ): Promise<Result<ReturnList, DomainError>> {
    return withTransactionRetry(5, () =>
      this.deps.unitOfWork.run<Result<ReturnList, DomainError>>(input.tenantId, async (tx) => {
        let facts = await this.deps.orders.readInTx(input.orderRef, input.tenantId, tx);
        if (facts === null) return err(new NotFoundError("Order not found"));
        let listing = await this.deps.returns.listByOrderTolerant(
          facts.canonicalRef,
          input.tenantId,
          tx,
        );
        const shouldPreview =
          allowPreview &&
          this.deps.stock !== undefined &&
          typeof input.actorId === "string" &&
          /\S/.test(input.actorId) &&
          listing.returns.some((rr) => rr.status.value === "inspection_completed");
        if (shouldPreview) {
          try {
            facts = await this.deps.orders.lockAndReadInTx(facts.canonicalRef, input.tenantId, tx);
            if (facts === null) throw new PreviewReadFailed();
            listing = await this.deps.returns.listByOrderTolerant(
              facts.canonicalRef,
              input.tenantId,
              tx,
            );
          } catch {
            throw new PreviewReadFailed();
          }
        }
        const acceptPreviews: Record<string, AcceptPreviewDto | { unavailable: true }> = {};
        for (const rr of listing.returns) {
          if (rr.status.value !== "inspection_completed") continue;
          if (!shouldPreview || !this.deps.stock || !input.actorId) {
            acceptPreviews[rr.id.toString()] = { unavailable: true };
            continue;
          }
          try {
            const lockedFacts = facts;
            const lines = rr.items.map((item) => {
              const orderLine = lockedFacts.lines.find(
                (line) => canonicalRef(line.orderItemRef) === canonicalRef(item.orderItemRef),
              );
              if (
                !orderLine ||
                orderLine.productRef !== item.productRef.value ||
                (item.variantRef !== null && item.variantRef !== orderLine.variantRef)
              )
                throw new Error("invalid return line");
              return {
                orderItemRef: canonicalRef(item.orderItemRef),
                productRef: item.productRef.value,
                variantRef: item.variantRef ?? orderLine.variantRef,
                quantity: item.quantity,
                disposition: "restock" as const,
                itemId: null,
              };
            });
            const preview = await this.deps.stock.preview(
              {
                tenantId: input.tenantId,
                returnId: rr.id.toString(),
                orderRef: facts.canonicalRef,
                orderRefAliases: facts.orderRefAliases,
                actorId: input.actorId,
                lines,
                orderLineIdentities: facts.lines.map((line) => ({
                  productId: line.productRef,
                  variantId: line.variantRef,
                })),
              },
              tx,
            );
            if (!isValidAcceptPreview(preview, lines)) throw new Error("invalid stock preview");
            acceptPreviews[rr.id.toString()] = preview;
          } catch {
            throw new PreviewReadFailed();
          }
        }
        const capacity = computeReturnCapacity(facts, listing.returns, {
          unreadable: listing.unreadable,
        });
        const blocked = capacity.orderBlocked || capacity.lines.some((line) => line.blocked);
        return ok({
          orderRef: facts.canonicalRef,
          returns: listing.returns,
          unreadable: listing.unreadable,
          returnable: capacity.lines,
          blocked: blocked
            ? { code: "RETURN_REVIEW_REQUIRED" as const, reasons: capacity.reviewReasons }
            : null,
          createRefusal:
            facts.cancelled && !facts.hasShipmentEvidence
              ? ("RETURN_ORDER_NOT_SHIPPED" as const)
              : null,
          acceptPreviews,
        });
      }),
    );
  }
}
