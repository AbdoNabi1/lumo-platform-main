import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import type { ReturnLifecycleDeps } from "../application/return-lifecycle.use-cases";
import type { TenantScopedUnitOfWork } from "../application/ports";
import { ReturnAttempt } from "../domain/return-attempt";
import { ReturnInspection } from "../domain/return-inspection";
import { attemptIdFor, ReturnRequest } from "../domain/return-request";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { ReturnReceipt } from "../domain/value-objects/return-receipt";
import { ReturnStatus, type ReturnStatusValue } from "../domain/value-objects/return-status";
import { InMemoryReturnRequestRepository } from "../infrastructure/in-memory-return-request-repository";
import { InMemoryTenantScopedUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { ReturnsEventTranslator } from "../infrastructure/returns-event-translator";

/** TEST WIRING ONLY: a real mapper-backed in-memory repository + outbox behind the lifecycle use-case deps. */

export const HARNESS_TENANT = "tenant-a";
export const HARNESS_RETURN = "00000000-0000-4000-8000-000000000001";
export const HARNESS_ORDER = "00000000-0000-4000-8000-000000000002";
export const HARNESS_LINE_A = "00000000-0000-4000-8000-000000000003";
export const HARNESS_LINE_B = "00000000-0000-4000-8000-000000000004";
export const HARNESS_PRODUCT = "00000000-0000-4000-8000-000000000005";
export const HARNESS_STAFF = "00000000-0000-4000-8000-000000000011";
export const HARNESS_STAFF_2 = "00000000-0000-4000-8000-000000000012";

export type SeedStage = "requested" | "rma_generated" | "package_received" | "inspection_completed";

function required<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

export function lifecycleHarness(options: { readonly unitOfWork?: TenantScopedUnitOfWork } = {}) {
  const outboxStore = new InMemoryOutboxStore();
  const repository = new InMemoryReturnRequestRepository({
    outbox: new OutboxWriter({
      store: outboxStore,
      translator: new ReturnsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock: { now: () => new Date("2026-07-12T00:00:00.000Z") },
      producer: "returns",
    }),
    context: rootEventContext({ generate: () => "00000000-0000-4000-8000-0000000009ff" }),
  });
  let counter = 0;
  const ids: IdGenerator = {
    generate: () => `00000000-0000-4000-8000-0000000001${String((counter += 1)).padStart(2, "0")}`,
  };
  let nowMs = Date.parse("2026-07-12T10:00:00.000Z");
  const clock: Clock = { now: () => new Date((nowMs += 60_000)) };
  const notified: string[] = [];
  const deps: ReturnLifecycleDeps = {
    returns: repository,
    unitOfWork: options.unitOfWork ?? new InMemoryTenantScopedUnitOfWork(),
    idGenerator: ids,
    clock,
    ordersPort: {
      reportReturnOutcome: (_orderRef, status) => {
        notified.push(status);
        return Promise.resolve();
      },
    },
    notifications: { notify: () => Promise.resolve() },
  };

  /** Builds a two-line return (quantities 2 and 3) through the strict domain methods up to `stage`, saves it, returns its id. */
  async function seed(stage: SeedStage, returnId = HARNESS_RETURN): Promise<string> {
    const reason = required(ReturnReason.create("defective"));
    const line = (ref: string, quantity: number) =>
      ReturnItem.create(
        UniqueEntityId.from(ref),
        ref,
        required(ProductRef.create(HARNESS_PRODUCT)),
        quantity,
        reason,
      );
    const returnRequest = ReturnRequest.create(
      UniqueEntityId.from(returnId),
      HARNESS_ORDER,
      [line(HARNESS_LINE_A, 2), line(HARNESS_LINE_B, 3)],
      { createdAt: clock.now() },
    );
    if (stage !== "requested") {
      returnRequest.approve(ids.generate(), clock.now());
      returnRequest.generateRma("RMA-1", ids.generate(), clock.now());
    }
    if (stage === "package_received" || stage === "inspection_completed") {
      returnRequest.markReceived({ actorId: HARNESS_STAFF }, ids.generate(), clock.now());
    }
    if (stage === "inspection_completed") {
      returnRequest.recordInspection(
        { itemRef: HARNESS_LINE_A, passed: true, confirmedQuantity: 2, actorId: HARNESS_STAFF },
        ids.generate(),
        clock.now(),
      );
      returnRequest.recordInspection(
        { itemRef: HARNESS_LINE_B, passed: true, confirmedQuantity: 3, actorId: HARNESS_STAFF },
        ids.generate(),
        clock.now(),
      );
    }
    await repository.save(returnRequest, HARNESS_TENANT);
    notified.length = 0;
    return returnId;
  }

  /**
   * A PRE-WAVE return exactly as the old code left it: the stated status with inspection entries that carry neither actor
   * nor quantity and (optionally) a legacy staff receipt, or no receipt at all (a bypassed state).
   */
  async function seedLegacy(
    status: ReturnStatusValue,
    legacy: {
      readonly inspected?: readonly {
        readonly itemRef: string;
        readonly passed: boolean;
        readonly note?: string;
      }[];
      readonly legacyReceipt?: boolean;
      /** The raw stored `decision` column (a stray `reject` key, say). */
      readonly decision?: Readonly<Record<string, unknown>>;
      /** Raw `warehouse_callback` attempt references exactly as the pre-wave code wrote them (`source:callbackId`). */
      readonly callbackReferences?: readonly string[];
    } = {},
    returnId = HARNESS_RETURN,
  ): Promise<string> {
    const reason = required(ReturnReason.create("defective"));
    const line = (ref: string, quantity: number) =>
      ReturnItem.create(
        UniqueEntityId.from(ref),
        ref,
        required(ProductRef.create(HARNESS_PRODUCT)),
        quantity,
        reason,
      );
    const receipt =
      legacy.legacyReceipt === true
        ? required(
            ReturnReceipt.legacyStaff({
              actorId: HARNESS_STAFF,
              at: clock.now(),
              source: "warehouse-1",
              callbackId: "cb-1",
            }),
          )
        : undefined;
    const returnRequest = ReturnRequest.reconstitute(
      UniqueEntityId.from(returnId),
      HARNESS_ORDER,
      [line(HARNESS_LINE_A, 2), line(HARNESS_LINE_B, 3)],
      ReturnStatus.from(status),
      0,
      {
        createdAt: clock.now(),
        ...(legacy.decision === undefined ? {} : { decision: legacy.decision }),
        attempts: (legacy.callbackReferences ?? []).map((reference, index) =>
          ReturnAttempt.create(
            UniqueEntityId.from(attemptIdFor(returnId, index)),
            "warehouse_callback",
            "succeeded",
            clock.now(),
            reference,
          ),
        ),
        ...(receipt === undefined ? {} : { receipt }),
        inspections: (legacy.inspected ?? []).map((entry, index) =>
          ReturnInspection.create(
            UniqueEntityId.from(`00000000-0000-4000-8000-00000000020${index}`),
            entry.itemRef,
            entry.passed,
            clock.now(),
            entry.note,
          ),
        ),
      },
    );
    await repository.save(returnRequest, HARNESS_TENANT);
    notified.length = 0;
    return returnId;
  }

  async function load(returnId = HARNESS_RETURN): Promise<ReturnRequest> {
    const found = await repository.findById(returnId, HARNESS_TENANT);
    if (found === null) throw new Error("fixture: return not found");
    return found;
  }

  /** The integration event types written to the outbox so far (oldest first). */
  function outboxTypes(): string[] {
    return outboxStore.snapshot().map((entry) => entry.headers["type"] ?? entry.topic);
  }

  return {
    repository,
    deps,
    ids,
    clock,
    notified,
    seed,
    seedLegacy,
    load,
    outboxTypes,
    outboxStore,
  };
}
