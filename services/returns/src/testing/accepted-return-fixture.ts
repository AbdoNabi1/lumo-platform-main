import { AcceptItems } from "../application/accept-items.use-case";
import { InMemoryTenantScopedUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { ReturnInspection } from "../domain/return-inspection";
import { ReturnRequest } from "../domain/return-request";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import { ReturnDisposition } from "../domain/value-objects/return-disposition";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";

/**
 * TEST WIRING ONLY (reachable only through the `@platform/returns/testing` subpath, never the package root): the public legacy accept is refused (`UPDATE_REQUIRED`), so a
 * downstream test that needs an ACCEPTED return seeds one through the SAME repository the code under test reads — built
 * with the strict domain methods (manual receipt, full inspection, a per-line disposition), never by forcing a status.
 */

export const FIXTURE_ACTOR = "00000000-0000-4000-8000-0000000000a1";

export interface AcceptedReturnLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly quantity: number;
  /** Defaults to `restock`. */
  readonly disposition?: string;
}

function required<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

/** Walks an aggregate from `requested` to `inspection_completed` with real evidence: manual receipt + full passing inspection. */
export function walkToInspectionCompleted(
  returnRequest: ReturnRequest,
  ids: IdGenerator,
  clock: Clock,
): void {
  returnRequest.approve(ids.generate(), clock.now());
  returnRequest.generateRma("RMA-1", ids.generate(), clock.now());
  returnRequest.markReceived({ actorId: FIXTURE_ACTOR }, ids.generate(), clock.now());
  for (const line of returnRequest.items) {
    returnRequest.recordInspection(
      {
        itemRef: line.orderItemRef,
        passed: true,
        confirmedQuantity: line.quantity,
        actorId: FIXTURE_ACTOR,
      },
      ids.generate(),
      clock.now(),
    );
  }
}

/** Accepts (strictly) an aggregate that is at `inspection_completed`. */
export function acceptAll(
  returnRequest: ReturnRequest,
  dispositions: readonly { readonly orderItemRef: string; readonly disposition: string }[],
  ids: IdGenerator,
  clock: Clock,
): void {
  returnRequest.acceptItems(
    dispositions.map((entry) => ({
      orderItemRef: entry.orderItemRef,
      disposition: required(ReturnDisposition.create(entry.disposition)),
    })),
    ids.generate(),
    clock.now(),
  );
}

/** Builds a return at `items_accepted` from scratch and saves it through `returns`. Returns its id. */
export async function seedAcceptedReturn(
  returns: ReturnRequestRepository,
  options: {
    readonly tenantId: string;
    readonly returnId: string;
    readonly orderRef: string;
    readonly lines: readonly AcceptedReturnLine[];
    readonly ids: IdGenerator;
    readonly clock: Clock;
  },
): Promise<string> {
  const items = options.lines.map((line) =>
    ReturnItem.create(
      UniqueEntityId.from(line.orderItemRef),
      line.orderItemRef,
      required(ProductRef.create(line.productRef)),
      line.quantity,
      required(ReturnReason.create("defective")),
    ),
  );
  const returnRequest = ReturnRequest.create(
    UniqueEntityId.from(options.returnId),
    options.orderRef,
    items,
    { createdAt: options.clock.now() },
  );
  walkToInspectionCompleted(returnRequest, options.ids, options.clock);
  acceptAll(
    returnRequest,
    options.lines.map((line) => ({
      orderItemRef: line.orderItemRef,
      disposition: line.disposition ?? "restock",
    })),
    options.ids,
    options.clock,
  );
  returnRequest.pullDomainEvents();
  await returns.save(returnRequest, options.tenantId);
  return options.returnId;
}

/** TEST ONLY: build the downstream fixture through the real decision use case. */
export async function seedDecisionAcceptedReturn(
  returns: ReturnRequestRepository,
  options: {
    readonly tenantId: string;
    readonly returnId: string;
    readonly orderRef: string;
    readonly lines: readonly AcceptedReturnLine[];
    readonly ids: IdGenerator;
    readonly clock: Clock;
  },
): Promise<string> {
  const items = options.lines.map((line) =>
    ReturnItem.create(
      UniqueEntityId.from(line.orderItemRef),
      line.orderItemRef,
      required(ProductRef.create(line.productRef)),
      line.quantity,
      required(ReturnReason.create("defective")),
    ),
  );
  const rr = ReturnRequest.create(UniqueEntityId.from(options.returnId), options.orderRef, items, {
    createdAt: options.clock.now(),
  });
  walkToInspectionCompleted(rr, options.ids, options.clock);
  rr.pullDomainEvents();
  await returns.save(rr, options.tenantId);
  const facts = {
    canonicalRef: options.orderRef,
    open: true,
    cancelled: false,
    hasShipmentEvidence: true,
    orderRefAliases: [options.orderRef],
    lines: options.lines.map((line) => ({
      orderItemRef: line.orderItemRef,
      productRef: line.productRef,
      variantRef: null,
      quantity: line.quantity,
    })),
  };
  const read = () => Promise.resolve(facts);
  const useCase = new AcceptItems({
    returns,
    unitOfWork: new InMemoryTenantScopedUnitOfWork(),
    idGenerator: options.ids,
    clock: options.clock,
    orders: { readInTx: read, lockAndReadInTx: read },
    stock: {
      preview: () => Promise.reject(new Error("fixture preview unavailable")),
      apply: (request) =>
        Promise.resolve({
          ok: true,
          lines: request.lines.map((line) => ({
            orderItemRef: line.orderItemRef,
            disposition: line.disposition,
            requestedQuantity: line.quantity,
            appliedQuantity: line.disposition === "restock" ? line.quantity : 0,
            outcome: line.disposition === "restock" ? "restocked" : "no_stock_effect",
            itemId: line.disposition === "restock" ? "0000000b-0000-4000-8000-0000000000bb" : null,
            warehouseId:
              line.disposition === "restock" ? "0000000c-0000-4000-8000-0000000000cc" : null,
          })),
        }),
    },
  });
  const result = await useCase.execute({
    tenantId: options.tenantId,
    returnId: options.returnId,
    actorId: FIXTURE_ACTOR,
    items: options.lines.map((line) => ({
      orderItemRef: line.orderItemRef,
      disposition: line.disposition ?? "restock",
    })),
  });
  if (!result.ok) throw result.error;
  return options.returnId;
}

/**
 * Appends raw inspection entries to a stored return, exactly as a pre-wave or corrupted history could hold them (no
 * validation: that is the point), and saves it. Test wiring for the "ambiguous history" cases.
 */
export async function appendInspectionHistory(
  returns: ReturnRequestRepository,
  options: {
    readonly tenantId: string;
    readonly returnId: string;
    readonly entries: readonly {
      readonly itemRef: string;
      readonly passed: boolean;
      readonly actorId?: string;
      readonly confirmedQuantity?: number;
      readonly note?: string;
    }[];
    readonly ids: IdGenerator;
    readonly at: Date;
  },
): Promise<void> {
  const returnRequest = await returns.findById(options.returnId, options.tenantId);
  if (returnRequest === null) throw new Error("fixture: return not found");
  const history = returnRequest.inspections as ReturnInspection[];
  for (const entry of options.entries) {
    history.push(
      ReturnInspection.create(
        UniqueEntityId.from(options.ids.generate()),
        entry.itemRef,
        entry.passed,
        options.at,
        entry.note,
        {
          ...(entry.actorId === undefined ? {} : { actorId: entry.actorId }),
          ...(entry.confirmedQuantity === undefined
            ? {}
            : { confirmedQuantity: entry.confirmedQuantity }),
        },
      ),
    );
  }
  await returns.save(returnRequest, options.tenantId);
}

/** Loads a return that is at `inspection_completed` (reached through the real actions), accepts it strictly and saves it. */
export async function acceptThroughRepository(
  returns: ReturnRequestRepository,
  options: {
    readonly tenantId: string;
    readonly returnId: string;
    readonly dispositions: readonly {
      readonly orderItemRef: string;
      readonly disposition: string;
    }[];
    readonly ids: IdGenerator;
    readonly clock: Clock;
  },
): Promise<void> {
  const returnRequest = await returns.findById(options.returnId, options.tenantId);
  if (returnRequest === null) throw new Error("fixture: return not found");
  acceptAll(returnRequest, options.dispositions, options.ids, options.clock);
  await returns.save(returnRequest, options.tenantId);
}
