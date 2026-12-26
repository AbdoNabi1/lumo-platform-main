import type { Money } from "@platform/domain";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { PaymentIntent } from "../domain/payment-intent";
import type {
  PaymentIntentBatchReader,
  PaymentIntentRepository,
  PaymentIntentRepricer,
} from "../domain/payment-intent-repository";

export interface InMemoryPaymentIntentRepositoryDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
}

/** In-memory `PaymentIntentRepository`. Persists the aggregate and writes events to the outbox on save. ADR-0014 (WP-10, T10.3): keyed by `(tenantId, intentId)`. */
export class InMemoryPaymentIntentRepository
  implements PaymentIntentRepository, PaymentIntentBatchReader, PaymentIntentRepricer
{
  private readonly store = new Map<string, Map<string, PaymentIntent>>();
  /** Like the column: written with the intent, then by `saveRepriced` only. */
  private readonly amounts = new Map<string, Money>();
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;

  constructor(deps: InMemoryPaymentIntentRepositoryDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
  }

  async save(intent: PaymentIntent, tenantId: string, tx?: unknown): Promise<void> {
    let bucket = this.store.get(tenantId);
    if (bucket === undefined) {
      bucket = new Map();
      this.store.set(tenantId, bucket);
    }
    bucket.set(intent.id.toString(), intent);
    const key = JSON.stringify([tenantId, intent.id.toString()]);
    if (!this.amounts.has(key)) this.amounts.set(key, intent.amount);
    await this.outbox.write(intent.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  async saveRepriced(intent: PaymentIntent, tenantId: string, tx?: unknown): Promise<void> {
    const id = intent.id.toString();
    const current = this.store.get(tenantId)?.get(id);
    if (
      current === undefined ||
      current.version !== intent.version ||
      current.status.value !== "created" ||
      current.provider !== "cod"
    ) {
      throw new ConcurrencyError(
        `PaymentIntent ${id} was modified concurrently (expected version ${intent.version})`,
      );
    }
    // One version on, so that an intent read before is refused the next time.
    this.store.get(tenantId)?.set(id, copyOf(intent, intent.amount, intent.version + 1));
    this.amounts.set(JSON.stringify([tenantId, id]), intent.amount);
    await this.outbox.write(intent.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  /** The intent as storage has it: its amount is the one last written, whatever was done to the object since. */
  private stored(id: string, tenantId: string): PaymentIntent | undefined {
    const intent = this.store.get(tenantId)?.get(id);
    const amount = this.amounts.get(JSON.stringify([tenantId, id]));
    if (intent === undefined || amount === undefined || intent.amount.equals(amount)) return intent;
    return copyOf(intent, amount, intent.version);
  }

  async findById(id: string, tenantId: string): Promise<PaymentIntent | null> {
    return this.stored(id, tenantId) ?? null;
  }

  /**
   * Scaffolding for A3's saga-activity idempotency (Sprint A0 precondition); not yet called by any
   * use case. Always returns `null` — the domain aggregate carries no `idempotencyKey` field yet,
   * so there is nothing to match against (mirrors the Prisma adapter's always-NULL column today).
   */
  async findByIdempotencyKey(
    _idempotencyKey: string,
    _tenantId: string,
  ): Promise<PaymentIntent | null> {
    return null;
  }

  /** Phase A.10 (Tasks 4-6): mirrors `PrismaPaymentIntentRepository.findByPspReference`. */
  async findByPspReference(pspReference: string, tenantId: string): Promise<PaymentIntent | null> {
    for (const [id, intent] of this.store.get(tenantId) ?? []) {
      if (intent.pspReference?.value === pspReference) return this.stored(id, tenantId) ?? null;
    }
    return null;
  }

  /** Mirrors `PrismaPaymentIntentRepository.findByIds`: this shop's intents among `ids`, deduped. */
  findByIds(ids: readonly string[], tenantId: string): Promise<readonly PaymentIntent[]> {
    try {
      return Promise.resolve(
        [...new Set(ids)].flatMap((id) => {
          const intent = this.stored(id, tenantId);
          return intent === undefined ? [] : [intent];
        }),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

/** The same intent with this amount and this version. */
function copyOf(intent: PaymentIntent, amount: Money, version: number): PaymentIntent {
  return PaymentIntent.reconstitute(
    intent.id,
    intent.orderRef,
    amount,
    intent.status,
    intent.charges,
    intent.refunds,
    version,
    {
      provider: intent.provider,
      providerTransactionRef: intent.providerTransactionRef,
      attempts: intent.attempts,
      pspReference: intent.pspReference,
      paymentMethod: intent.paymentMethod,
      authorizedAmount: intent.authorizedAmount,
    },
  );
}
