import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import type { PaymentIntent } from "../domain/payment-intent";
import type {
  PaymentIntentBatchReader,
  PaymentIntentRepository,
  PaymentIntentRepricer,
} from "../domain/payment-intent-repository";
import { PaymentIntentMapper } from "./payment-intent.mapper";

export interface PrismaPaymentIntentRepositoryDeps {
  readonly prisma: Database;
  readonly outbox: OutboxWriter<TransactionClient>;
  readonly context: EventContext;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTENT_CHILDREN = {
  charges: { orderBy: { occurredAt: "asc" as const } },
  refunds: { orderBy: { occurredAt: "asc" as const } },
  attempts: { orderBy: { occurredAt: "asc" as const } },
};

/**
 * Production `PaymentIntentRepository` on the `payments` schema. Charges/attempts are append-only
 * (`skipDuplicates`, PK = entity id — never rewritten). Refunds are append-only in identity/amount/
 * occurredAt but their `status` transitions exactly once post-creation (`pending` ->
 * `completed`|`failed`, Phase A.4 refund-concurrency remediation), and the send/settlement fields
 * (`sent_at`, `settled_*`, `failure_reason`) are written after creation too — per row, update then
 * create, so they are durably visible to every subsequent reader, not silently dropped by
 * `skipDuplicates`. The intent's version check runs first, so no refund row is touched by a stale
 * writer. Optimistic locking (`version`) + same-transaction outbox
 * per ADR-0003. Only `psp_token`/`payment_method` (tokenized) are stored — card data never
 * touches this schema (G-27).
 */
export class PrismaPaymentIntentRepository
  implements PaymentIntentRepository, PaymentIntentBatchReader, PaymentIntentRepricer
{
  private readonly deps: PrismaPaymentIntentRepositoryDeps;

  constructor(deps: PrismaPaymentIntentRepositoryDeps) {
    this.deps = deps;
  }

  async save(intent: PaymentIntent, tenantId: string, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    if (intent.version === 0) {
      const row = PaymentIntentMapper.toIntentRow(intent, tenantId);
      await client.paymentIntent.create({
        data: { ...row, paymentMethod: row.paymentMethod },
      });
    } else {
      await this.updateRow(client, intent, tenantId);
    }
    await this.writeChildren(client, intent, tenantId);
  }

  async saveRepriced(intent: PaymentIntent, tenantId: string, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    await this.updateRow(client, intent, tenantId, {
      where: { status: "created", provider: "cod" },
      data: { amountMinor: intent.amount.amountMinor },
    });
    await this.writeChildren(client, intent, tenantId);
  }

  /** The intent row by optimistic lock. The amount is not among what it writes unless `extra` says so. */
  private async updateRow(
    client: TransactionClient,
    intent: PaymentIntent,
    tenantId: string,
    extra: {
      readonly where?: { readonly status: string; readonly provider: string };
      readonly data?: { readonly amountMinor: number };
    } = {},
  ): Promise<void> {
    const intentId = intent.id.toString();
    const row = PaymentIntentMapper.toIntentRow(intent, tenantId);
    const updated = await client.paymentIntent.updateMany({
      where: { id: intentId, tenantId, version: intent.version, ...extra.where },
      data: {
        status: row.status,
        pspReference: row.pspReference,
        providerTransactionRef: row.providerTransactionRef,
        paymentMethod: row.paymentMethod,
        authorizedAmountMinor: row.authorizedAmountMinor,
        ...extra.data,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) {
      throw new ConcurrencyError(
        `PaymentIntent ${intentId} was modified concurrently (expected version ${intent.version})`,
      );
    }
  }

  /** Charges, refunds, attempts and the events not yet published. */
  private async writeChildren(
    client: TransactionClient,
    intent: PaymentIntent,
    tenantId: string,
  ): Promise<void> {
    const charges = PaymentIntentMapper.toChargeRows(intent, tenantId);
    if (charges.length > 0) {
      await client.charge.createMany({ data: charges, skipDuplicates: true });
    }
    const refunds = PaymentIntentMapper.toRefundRows(intent, tenantId);
    for (const refund of refunds) {
      // Scoped to (id, tenantId) rather than `upsert`ed by id alone (G-76): an id collision with
      // another tenant's refund then fails create's own primary-key constraint instead of settling
      // that tenant's row.
      const updated = await client.refund.updateMany({
        where: { id: refund.id, tenantId },
        data: {
          status: refund.status,
          sentAt: refund.sentAt,
          settledAt: refund.settledAt,
          settledBy: refund.settledBy,
          settlementNote: refund.settlementNote,
          failureReason: refund.failureReason,
        },
      });
      if (updated.count === 0) {
        await client.refund.create({ data: refund });
      }
    }
    const attempts = PaymentIntentMapper.toAttemptRows(intent, tenantId);
    if (attempts.length > 0) {
      await client.paymentAttempt.createMany({ data: attempts, skipDuplicates: true });
    }

    await this.deps.outbox.write(
      intent.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  /** ADR-0014: `tenantId` is an explicit parameter; reuse the caller's `tx` if given, else scope via `runReadScoped`. */
  async findById(id: string, tenantId: string, tx?: unknown): Promise<PaymentIntent | null> {
    // A provider's callback asks with the provider's own reference first (`RecordWebhook`): not a UUID, so not an id
    // of ours, and Postgres refuses to compare the two.
    if (!UUID_PATTERN.test(id)) return null;
    return this.findOne({ id, tenantId }, tenantId, tx);
  }

  /** Scaffolding for A3's saga-activity idempotency (Sprint A0 precondition); not yet called by any use case. */
  async findByIdempotencyKey(
    idempotencyKey: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<PaymentIntent | null> {
    return this.findOne({ idempotencyKey, tenantId }, tenantId, tx);
  }

  /** Phase A.10 (Tasks 4-6): correlates a PSP webhook's own reference (e.g. Stripe's `pi_...` id) to our domain intent. */
  async findByPspReference(
    pspReference: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<PaymentIntent | null> {
    return this.findOne({ pspReference, tenantId }, tenantId, tx);
  }

  /** Order operations Part 1: this shop's intents among `ids`, in one read. Non-UUID ids (legacy refs) can match no row and are not sent. */
  async findByIds(
    ids: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly PaymentIntent[]> {
    const wanted = [...new Set(ids)].filter((id) => UUID_PATTERN.test(id));
    if (wanted.length === 0) return [];
    const run = (client: TransactionClient) =>
      client.paymentIntent.findMany({
        where: { tenantId, id: { in: wanted } },
        include: INTENT_CHILDREN,
      });
    const rows =
      tx !== undefined && tx !== null
        ? await run(tx as TransactionClient)
        : await runReadScoped(this.deps.prisma, tenantId, run);
    return rows.map((row) =>
      PaymentIntentMapper.toDomain(
        { ...row, paymentMethod: row.paymentMethod as { token: string; brand?: string } },
        row.charges,
        row.refunds,
        row.attempts,
      ),
    );
  }

  /** Shared lookup — every caller's `where` already carries `tenantId`; reads run via `runReadScoped` unless the caller supplied its `tx`. */
  private async findOne(
    where: { readonly tenantId: string } & Record<string, string>,
    tenantId: string,
    tx: unknown,
  ): Promise<PaymentIntent | null> {
    const run = (client: TransactionClient) =>
      client.paymentIntent.findFirst({
        where,
        include: INTENT_CHILDREN,
      });
    const row =
      tx !== undefined && tx !== null
        ? await run(tx as TransactionClient)
        : await runReadScoped(this.deps.prisma, tenantId, run);
    if (row === null) return null;
    return PaymentIntentMapper.toDomain(
      { ...row, paymentMethod: row.paymentMethod as { token: string; brand?: string } },
      row.charges,
      row.refunds,
      row.attempts,
    );
  }

  private requireTx(tx: unknown): TransactionClient {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaPaymentIntentRepository.save requires the unit of work's transaction client (ADR-0003).",
      );
    }
    return tx as TransactionClient;
  }
}
