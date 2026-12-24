import type {
  IdGenerator,
  PaymentProvider,
  ProviderIntent,
  RefundOutcome,
  RefundOutcomeQuery,
  RefundOutcomeReader,
  RefundRequestContext,
} from "@platform/contracts";
import { Money, UniqueEntityId, type DomainEvent } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import {
  RefundPaymentLifecycle,
  type PaymentLifecycleDeps,
  type RefundPaymentLifecycleInput,
} from "../application/payment-lifecycle.use-cases";
import type { NotificationPort, PaymentNotificationEvent, OrdersPort } from "../application/ports";
import { PaymentIntent } from "../domain/payment-intent";
import type { Refund } from "../domain/refund";
import { PaymentMethod, PspReference } from "../domain/value-objects/payment-references";
import type { ProviderCapabilities } from "../domain/value-objects/provider-capabilities";
import { PostgresLikePaymentIntentRepository } from "./postgres-like-payment-intent-repository";
import { staticProviders } from "./static-provider-resolver";

/** TEST SUPPORT ONLY: the lifecycle over a version-checked store, a movable clock and a fake provider. */

export const T0 = new Date("2026-12-01T10:00:00.000Z");
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;

export class MutableClock {
  private ms = T0.getTime();
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** What an injected process death throws. */
export class Crash extends Error {}

/** Thrown by the store in memory: a save that the test makes lose the version race. */
export interface CrashPoint {
  /** 1-based number of the transaction (`run`) of this unit of work. */
  readonly run: number;
  readonly when: "before-commit" | "after-commit";
}

/**
 * Shows whether a transaction is open and counts commits. A `before-commit` crash rolls the store back
 * (sequential tests only: the rollback restores the whole store).
 */
export class TrackingUnitOfWork implements TransactionalUnitOfWork<unknown> {
  runs = 0;
  open = 0;
  committed = 0;
  crash?: CrashPoint;
  beforeCommit?: (run: number) => void;
  afterCommit?: (run: number) => void;

  constructor(private readonly store: PostgresLikePaymentIntentRepository) {}

  async run<T>(work: (context: unknown) => Promise<T>): Promise<T> {
    const run = ++this.runs;
    const snapshot = this.store.snapshot();
    this.open += 1;
    let result: T;
    try {
      result = await work(undefined);
      this.beforeCommit?.(run);
      if (this.crash?.run === run && this.crash.when === "before-commit") {
        this.store.restore(snapshot);
        throw new Crash(`died inside transaction ${run}`);
      }
    } finally {
      this.open -= 1;
    }
    this.committed += 1;
    this.afterCommit?.(run);
    if (this.crash?.run === run && this.crash.when === "after-commit") {
      throw new Crash(`died after transaction ${run}`);
    }
    return result;
  }
}

export interface ProviderCall {
  readonly providerRef: string;
  readonly amountMinor: number;
  readonly idempotencyKey: string;
  readonly context?: RefundRequestContext;
}

/** A provider whose `refund` answers, refuses or fails as the test says. No outcome reader. */
export class FakeRefundProvider implements PaymentProvider {
  readonly calls: ProviderCall[] = [];
  /** Runs inside every `refund` call; throwing is the provider's answer. */
  onRefund: (call: ProviderCall) => void | Promise<void> = () => {};

  createIntent(): Promise<ProviderIntent> {
    return Promise.reject(new Error("not used"));
  }
  capture(): Promise<void> {
    return Promise.resolve();
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
  verifyWebhook(): Promise<boolean> {
    return Promise.resolve(true);
  }
  async refund(
    providerRef: string,
    amountMinor: number,
    idempotencyKey: string,
    context?: RefundRequestContext,
  ): Promise<void> {
    const call = { providerRef, amountMinor, idempotencyKey, context };
    this.calls.push(call);
    await this.onRefund(call);
  }
}

/** A provider that can also be asked what became of a refund (as Stripe can). */
export class ReadingRefundProvider extends FakeRefundProvider implements RefundOutcomeReader {
  readonly reads: RefundOutcomeQuery[] = [];
  answer: RefundOutcome = "unknown";
  onRead: () => void | Promise<void> = () => {};

  async readRefundOutcome(query: RefundOutcomeQuery): Promise<RefundOutcome> {
    this.reads.push(query);
    await this.onRead();
    return this.answer;
  }
}

export class RecordingPorts implements NotificationPort, OrdersPort {
  readonly mails: (PaymentNotificationEvent | undefined)[] = [];
  readonly reports: string[] = [];
  notify(
    _orderRef: string,
    _status: string,
    _tenantId: string,
    event?: PaymentNotificationEvent,
  ): Promise<void> {
    this.mails.push(event);
    return Promise.resolve();
  }
  reportPaymentOutcome(_orderRef: string, status: string): Promise<void> {
    this.reports.push(status);
    return Promise.resolve();
  }
}

/** A store that only answers for its own tenant, and keeps the events each committed save carried. */
export class RecordingStore extends PostgresLikePaymentIntentRepository {
  readonly events: DomainEvent[] = [];
  /** Awaited after a read, to line two callers up on the same version. */
  afterFind?: () => Promise<void>;
  /** Throwing here fails that save (e.g. with `ConcurrencyError`). */
  beforeSave?: (intent: PaymentIntent) => void;

  override async findById(id: string, tenantId: string): Promise<PaymentIntent | null> {
    if (tenantId !== "tenant-a") return null;
    const found = await super.findById(id, tenantId);
    await this.afterFind?.();
    return found;
  }

  override async save(intent: PaymentIntent, tenantId: string): Promise<void> {
    this.beforeSave?.(intent);
    await super.save(intent, tenantId);
    this.events.push(...intent.pullDomainEvents());
  }
}

/** Resolves once `parties` callers have arrived; later arrivals pass straight through. */
export function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release: () => void = () => {};
  const all = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    arrived += 1;
    if (arrived === parties) release();
    return arrived <= parties ? all : Promise.resolve();
  };
}

export function sequentialIds(prefix = "id"): IdGenerator {
  let n = 0;
  return { generate: () => `${prefix}-${++n}` };
}

export function usd(amountMinor: number): Money {
  const result = Money.create(amountMinor, "USD");
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

/** A captured, provider-authorised intent — the only shape that reaches a card provider. */
export function seedCaptured(
  store: PostgresLikePaymentIntentRepository,
  id = "pi-1",
  options: {
    readonly amountMinor?: number;
    readonly provider?: string;
    readonly pspReference?: boolean;
  } = {},
): void {
  const amountMinor = options.amountMinor ?? 1000;
  const intent = PaymentIntent.createIntent(
    UniqueEntityId.from(id),
    `order-${id}`,
    usd(amountMinor),
    options.provider ?? "stripe",
  );
  intent.markProcessing("seed-1", T0);
  if (options.pspReference !== false) {
    const reference = PspReference.create(`psp-ref-${id}`);
    const method = PaymentMethod.create("tok_seed", "visa");
    if (!reference.ok || !method.ok) throw new Error("invalid fixture");
    intent.authorize(reference.value, method.value, amountMinor, "seed-2", T0);
    intent.requestCapture("seed-3", T0);
  } else {
    intent.transition("authorized", "seed-2", T0);
    intent.requestCapture("seed-3", T0);
  }
  intent.markCaptured("seed-4", T0);
  intent.pullDomainEvents();
  store.seed(intent);
}

export interface HarnessOptions {
  readonly provider?: FakeRefundProvider;
  readonly capabilities?: ProviderCapabilities;
  readonly deps?: Partial<PaymentLifecycleDeps>;
}

export function harness(options: HarnessOptions = {}) {
  const store = new RecordingStore();
  const clock = new MutableClock();
  const uow = new TrackingUnitOfWork(store);
  const provider = options.provider ?? new FakeRefundProvider();
  const ports = new RecordingPorts();
  const deps: PaymentLifecycleDeps = {
    intents: store,
    unitOfWork: uow,
    idGenerator: sequentialIds(),
    clock,
    providers: staticProviders(provider, options.capabilities),
    notifications: ports,
    ordersPort: ports,
    ...options.deps,
  };
  const lifecycle = new RefundPaymentLifecycle(deps);
  const refund = (input: Partial<RefundPaymentLifecycleInput> = {}) =>
    lifecycle.execute({
      tenantId: "tenant-a",
      paymentIntentId: "pi-1",
      amountMinor: 400,
      currency: "USD",
      idempotencyKey: "k-1",
      ...input,
    });
  const stored = async (id = "pi-1"): Promise<PaymentIntent> => {
    const intent = await store.findById(id, "tenant-a");
    if (intent === null) throw new Error("fixture missing");
    return intent;
  };
  const rows = async (id = "pi-1"): Promise<readonly Refund[]> => (await stored(id)).refunds;
  return { store, clock, uow, provider, ports, deps, lifecycle, refund, stored, rows };
}
