import { createHash } from "node:crypto";
import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import {
  type DomainError,
  type FieldIssue,
  NotFoundError,
  UnexpectedError,
  ValidationError,
} from "@platform/utils";
import { ReturnRefusalError } from "../domain/errors";
import { canonicalRef, computeReturnCapacity } from "../domain/return-capacity";
import { ReturnRequest } from "../domain/return-request";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import {
  ReturnSubmission,
  SUBMISSION_KEY_MAX_LENGTH,
} from "../domain/value-objects/return-submission";
import type { ReturnOrderFacts, ReturnOrdersPort, TenantScopedUnitOfWork } from "./ports";
import { withTransactionRetry } from "./transaction-retry";

export interface CreateReturnRequestItemInput {
  readonly orderItemRef: string;
  /** Optional: when supplied it must equal the order line's product (the stored value is ALWAYS the order's). */
  readonly productRef?: string;
  readonly quantity: number;
  readonly reasonCode: string;
  readonly reasonNote?: string;
}

export interface CreateReturnRequestInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
  readonly items: readonly CreateReturnRequestItemInput[];
  /** The `Idempotency-Key` header value (1..200). Absent = the documented legacy unkeyed create. */
  readonly submissionKey?: string;
}

export interface ReturnStatusOutput {
  readonly returnId: string;
  readonly status: string;
}

export interface CreateReturnOutput extends ReturnStatusOutput {
  /** True when the key already named an identical create: the existing request is answered, nothing is written. */
  readonly replay: boolean;
}

export interface CreateReturnRequestDeps {
  readonly returns: ReturnRequestRepository;
  readonly unitOfWork: TenantScopedUnitOfWork;
  readonly orders: ReturnOrdersPort;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
}

const MAX_ATTEMPTS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ValidLine {
  readonly ref: string;
  readonly productRef: string | undefined;
  readonly quantity: number;
  readonly reasonCode: string;
  readonly reasonNote: string | undefined;
}

/**
 * The canonical identity of a create: sha256 (lowercase hex) of the exact JSON
 * `{"v":1,"order":"<uuid>","lines":[{"ref":"<uuid>","qty":n,"reason":"<code>","note":"<string|null>"}…]}` — lines sorted
 * by canonical ref, keys in this order, no whitespace. The supplied product is deliberately NOT part of it (the order
 * is the authority); it is validated against the order line before any keyed success instead.
 */
export function computeSubmissionDigest(
  canonicalOrder: string,
  lines: readonly Pick<ValidLine, "ref" | "quantity" | "reasonCode" | "reasonNote">[],
): string {
  const sorted = [...lines].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const canonical = JSON.stringify({
    v: 1,
    order: canonicalOrder,
    lines: sorted.map((line) => ({
      ref: line.ref,
      qty: line.quantity,
      reason: line.reasonCode,
      note: line.reasonNote ?? null,
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function lineInvalid(fields: readonly FieldIssue[], text: string): ReturnRefusalError {
  return new ReturnRefusalError("RETURN_LINE_INVALID", text, { fields });
}

/**
 * Opens a return request (RMA) for an order's items — the entry point into the Sprint 4.11 lifecycle.
 *
 * Every database read and write happens inside ONE tenant-scoped transaction whose FIRST statement is the order lock;
 * the whole attempt is repeated on a fresh transaction after a retryable failure (conflict, lock timeout, deadlock,
 * serialization) and NEVER after a refusal, which is a returned value and writes nothing:
 *
 * 1. validate the input without I/O, canonicalize (lowercase UUIDs) THEN reject duplicates, compute the digest;
 * 2. lock + read the order (`null` = 404; `open` is never a gate);
 * 3. keyed: look the key up BEFORE eligibility and capacity — same digest replays the stored request (after validating
 *    the supplied products against the order's lines), another digest is `RETURN_SUBMISSION_CONFLICT`;
 * 4. new: lines must exist on the order with the supplied product; a cancelled order with no shipment evidence is
 *    `RETURN_ORDER_NOT_SHIPPED`; the shared capacity rule decides the rest; the order's product/variant is copied.
 */
export class CreateReturnRequest implements UseCase<
  CreateReturnRequestInput,
  CreateReturnOutput,
  DomainError
> {
  private readonly deps: CreateReturnRequestDeps;

  constructor(deps: CreateReturnRequestDeps) {
    this.deps = deps;
  }

  async execute(input: CreateReturnRequestInput): Promise<Result<CreateReturnOutput, DomainError>> {
    const orderRef = input.orderRef.trim();
    // a non-UUID text can name no order: 404 without any transaction (mirrors the order lock helper)
    if (!UUID.test(orderRef)) return err(new NotFoundError("Order not found"));
    const canonicalOrder = orderRef.toLowerCase();

    const key = input.submissionKey;
    if (key !== undefined && (key.length < 1 || key.length > SUBMISSION_KEY_MAX_LENGTH)) {
      return err(
        new ValidationError("Invalid idempotency key", [
          {
            field: "idempotency-key",
            message: `must be 1 to ${SUBMISSION_KEY_MAX_LENGTH} characters`,
          },
        ]),
      );
    }

    const validated = this.validate(input);
    if (!validated.ok) return validated;
    const lines = validated.value;
    const digest = computeSubmissionDigest(canonicalOrder, lines);
    let submission: ReturnSubmission | undefined;
    if (key !== undefined) {
      const created = ReturnSubmission.create(key, digest);
      if (!created.ok) return err(created.error);
      submission = created.value;
    }

    return withTransactionRetry(MAX_ATTEMPTS, () =>
      this.deps.unitOfWork.run<Result<CreateReturnOutput, DomainError>>(input.tenantId, (tx) =>
        this.attempt(input.tenantId, canonicalOrder, lines, submission, tx),
      ),
    );
  }

  private validate(input: CreateReturnRequestInput): Result<readonly ValidLine[], DomainError> {
    if (input.items.length === 0) {
      return err(
        new ValidationError("Invalid return request", [
          { field: "items", message: "must not be empty" },
        ]),
      );
    }
    const lines: ValidLine[] = [];
    const issues: FieldIssue[] = [];
    const seen = new Map<string, number>();
    input.items.forEach((item, index) => {
      const ref = item.orderItemRef.trim();
      if (!UUID.test(ref)) {
        issues.push({ field: `items.${index}.orderItemRef`, message: "must be an order line id" });
        return;
      }
      const canonical = canonicalRef(ref);
      const first = seen.get(canonical);
      if (first !== undefined) {
        issues.push({
          field: `items.${index}.orderItemRef`,
          message: `duplicates items.${first}.orderItemRef`,
        });
        return;
      }
      seen.set(canonical, index);
      if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) {
        issues.push({
          field: `items.${index}.quantity`,
          message: "must be a positive whole number",
        });
        return;
      }
      if (item.productRef !== undefined && item.productRef.trim() === "") {
        issues.push({ field: `items.${index}.productRef`, message: "must not be empty" });
        return;
      }
      const reason = ReturnReason.create(item.reasonCode, item.reasonNote);
      if (!reason.ok) {
        issues.push({ field: `items.${index}.reasonCode`, message: "must not be empty" });
        return;
      }
      lines.push({
        ref: canonical,
        productRef: item.productRef,
        quantity: item.quantity,
        reasonCode: item.reasonCode,
        reasonNote: item.reasonNote,
      });
    });
    if (issues.length > 0) return err(lineInvalid(issues, "the return lines are not valid"));
    return ok(lines);
  }

  private async attempt(
    tenantId: string,
    canonicalOrder: string,
    lines: readonly ValidLine[],
    submission: ReturnSubmission | undefined,
    tx: unknown,
  ): Promise<Result<CreateReturnOutput, DomainError>> {
    // FIRST statement: lock the order (normalized BEFORE the lock) and read its authoritative facts in this tx
    const facts = await this.deps.orders.lockAndReadInTx(canonicalOrder, tenantId, tx);
    if (facts === null) return err(new NotFoundError("Order not found"));

    // replay BEFORE any mutable eligibility or capacity check
    if (submission !== undefined) {
      const existing = await this.deps.returns.findBySubmissionKey(submission.key, tenantId, tx);
      if (existing !== null) {
        if (existing.submission?.digest !== submission.digest) {
          return err(
            new ReturnRefusalError(
              "RETURN_SUBMISSION_CONFLICT",
              "this idempotency key already created a different return",
              { details: { returnId: existing.id.toString() } },
            ),
          );
        }
        // the digest omits the product, so a keyed success still proves the supplied products against the order
        const invalid = this.invalidLines(facts, lines);
        if (invalid !== null) return err(invalid);
        return ok({
          returnId: existing.id.toString(),
          status: existing.status.value,
          replay: true,
        });
      }
    }

    const invalid = this.invalidLines(facts, lines);
    if (invalid !== null) return err(invalid);

    if (facts.cancelled && !facts.hasShipmentEvidence) {
      return err(
        new ReturnRefusalError(
          "RETURN_ORDER_NOT_SHIPPED",
          "the order was cancelled before anything shipped, so nothing can come back",
          { details: { orderRef: facts.canonicalRef } },
        ),
      );
    }

    const listing = await this.deps.returns.listByOrderTolerant(facts.canonicalRef, tenantId, tx);
    const capacity = computeReturnCapacity(facts, listing.returns, {
      unreadable: listing.unreadable,
    });
    const byRef = new Map(capacity.lines.map((line) => [line.orderItemRef, line]));
    const blockedLine = lines.some((line) => byRef.get(line.ref)?.blocked !== false);
    if (capacity.orderBlocked || blockedLine) {
      return err(
        new ReturnRefusalError(
          "RETURN_REVIEW_REQUIRED",
          "the order's earlier returns need a manual review before another can be opened",
          {
            details: {
              orderRef: facts.canonicalRef,
              reasons: capacity.reviewReasons.filter(
                (reason) =>
                  capacity.orderBlocked ||
                  reason.orderItemRef === undefined ||
                  lines.some((line) => line.ref === reason.orderItemRef),
              ),
            },
          },
        ),
      );
    }
    const exceeded = lines
      .map((line) => ({
        orderItemRef: line.ref,
        requested: line.quantity,
        available: byRef.get(line.ref)?.available ?? 0,
      }))
      .filter((line) => line.requested > line.available);
    if (exceeded.length > 0) {
      return err(
        new ReturnRefusalError(
          "RETURN_QUANTITY_EXCEEDED",
          "more units were requested than can still be returned",
          { details: { lines: exceeded } },
        ),
      );
    }

    const items: ReturnItem[] = [];
    for (const line of lines) {
      const orderLine = facts.lines.find((l) => canonicalRef(l.orderItemRef) === line.ref);
      if (orderLine === undefined) {
        return err(new UnexpectedError("a validated return line vanished from the order"));
      }
      const product = ProductRef.create(orderLine.productRef);
      if (!product.ok) return err(product.error);
      const reason = ReturnReason.create(line.reasonCode, line.reasonNote);
      if (!reason.ok) return err(reason.error);
      items.push(
        ReturnItem.create(
          UniqueEntityId.from(line.ref),
          line.ref,
          product.value,
          line.quantity,
          reason.value,
          undefined,
          orderLine.variantRef,
        ),
      );
    }
    const id = UniqueEntityId.from(this.deps.idGenerator.generate());
    const returnRequest = ReturnRequest.create(id, facts.canonicalRef, items, {
      createdAt: this.deps.clock.now(),
      submission,
    });
    await this.deps.returns.save(returnRequest, tenantId, tx);
    return ok({ returnId: id.toString(), status: returnRequest.status.value, replay: false });
  }

  /** 422 for a line that is not on the order or whose supplied product is not the order line's product. */
  private invalidLines(
    facts: ReturnOrderFacts,
    lines: readonly ValidLine[],
  ): ReturnRefusalError | null {
    const issues: FieldIssue[] = [];
    lines.forEach((line, index) => {
      const orderLine = facts.lines.find((l) => canonicalRef(l.orderItemRef) === line.ref);
      if (orderLine === undefined) {
        issues.push({
          field: `items.${index}.orderItemRef`,
          message: "is not a line of this order",
        });
      } else if (line.productRef !== undefined && line.productRef !== orderLine.productRef) {
        issues.push({
          field: `items.${index}.productRef`,
          message: "does not match the product of this order line",
        });
      }
    });
    return issues.length === 0 ? null : lineInvalid(issues, "the return lines are not valid");
  }
}
