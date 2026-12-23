import { ConcurrencyError } from "@platform/utils";
import type { PaymentIntent } from "../domain/payment-intent";
import type { PaymentIntentRepository } from "../domain/payment-intent-repository";
import {
  PaymentIntentMapper,
  type PaymentIntentRow,
} from "../infrastructure/payment-intent.mapper";

/**
 * Phase A.4 (refund-concurrency remediation). This is deliberately NOT
 * `InMemoryPaymentIntentRepository` (`infrastructure/in-memory-payment-intent-repository.ts`) —
 * that repository stores the live aggregate object by reference and never checks `version` at all,
 * so it cannot prove anything about the real cross-replica race (two Postgres transactions each
 * with their OWN row snapshot, serialized only by the `version` column). This fake instead
 * round-trips every read/write through `PaymentIntentMapper` (the exact same plain-row shapes
 * `PrismaPaymentIntentRepository` persists) so `findById` returns an INDEPENDENT snapshot every
 * call (mutating one caller's returned aggregate can never leak into another's) and `save`
 * reproduces Postgres's `UPDATE ... WHERE id = ? AND version = ?` contract exactly: a write whose
 * `version` no longer matches the stored row throws `ConcurrencyError`, precisely mirroring
 * `PrismaPaymentIntentRepository.save`.
 */
export class PostgresLikePaymentIntentRepository implements PaymentIntentRepository {
  private readonly rows = new Map<
    string,
    {
      intentRow: PaymentIntentRow;
      chargeRows: ReturnType<typeof PaymentIntentMapper.toChargeRows>;
      refundRows: ReturnType<typeof PaymentIntentMapper.toRefundRows>;
      attemptRows: ReturnType<typeof PaymentIntentMapper.toAttemptRows>;
    }
  >();
  private readonly tenantId = "tenant-local";

  /** The stored rows as they are now; `restore` puts them back (a rolled-back transaction). */
  snapshot(): ReadonlyMap<string, unknown> {
    return new Map(this.rows);
  }

  restore(snapshot: ReadonlyMap<string, unknown>): void {
    this.rows.clear();
    for (const [id, row] of snapshot as typeof this.rows) this.rows.set(id, row);
  }

  /** Seeds a row as already durably persisted (version 1 — mirrors a real create()'s stored version). */
  seed(intent: PaymentIntent): void {
    this.write(intent, 1);
  }

  save(intent: PaymentIntent, _tenantId: string): Promise<void> {
    const id = intent.id.toString();
    const existing = this.rows.get(id);
    if (existing === undefined) {
      this.write(intent, 1);
      return Promise.resolve();
    }
    if (existing.intentRow.version !== intent.version) {
      return Promise.reject(
        new ConcurrencyError(
          `PaymentIntent ${id} was modified concurrently (expected version ${intent.version})`,
        ),
      );
    }
    this.write(intent, existing.intentRow.version + 1);
    return Promise.resolve();
  }

  findById(id: string, _tenantId: string): Promise<PaymentIntent | null> {
    return Promise.resolve(this.load(id));
  }

  findByIdempotencyKey(_key: string, _tenantId: string): Promise<PaymentIntent | null> {
    return Promise.resolve(null);
  }

  findByPspReference(pspReference: string, _tenantId: string): Promise<PaymentIntent | null> {
    const found = [...this.rows.values()].find((r) => r.intentRow.pspReference === pspReference);
    return Promise.resolve(found === undefined ? null : this.load(found.intentRow.id));
  }

  private load(id: string): PaymentIntent | null {
    const row = this.rows.get(id);
    if (row === undefined) return null;
    return PaymentIntentMapper.toDomain(
      row.intentRow,
      row.chargeRows,
      row.refundRows,
      row.attemptRows,
    );
  }

  private write(intent: PaymentIntent, version: number): void {
    const intentRow = {
      ...PaymentIntentMapper.toIntentRow(intent, this.tenantId),
      version,
    } as PaymentIntentRow;
    this.rows.set(intent.id.toString(), {
      intentRow,
      chargeRows: PaymentIntentMapper.toChargeRows(intent, this.tenantId),
      refundRows: PaymentIntentMapper.toRefundRows(intent, this.tenantId),
      attemptRows: PaymentIntentMapper.toAttemptRows(intent, this.tenantId),
    });
  }
}
