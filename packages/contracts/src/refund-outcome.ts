/**
 * A PROVEN refusal: the refund was not paid. Adapters throw it only when the call was never sent or the
 * provider answered with a definite refusal. When in doubt, throw anything else - the safe side.
 * `message` must carry no credential, token or raw response body.
 */
export class RefundRefusedError extends Error {
  constructor(message: string, options: { readonly cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "RefundRefusedError";
  }
}

export interface RefundOutcomeQuery {
  /** What the refund was addressed by: `providerTransactionRef ?? pspReference`. */
  readonly providerRef: string;
  /** Our `payments.refunds.id`. */
  readonly refundId: string;
  readonly amountMinor: number;
  /** When the refund was claimed for sending (`sent_at`). */
  readonly sentAt: Date;
}

export type RefundOutcome = "completed" | "refused" | "unknown";

/**
 * Separate optional port (same pattern as `OffSessionCharger`): a provider that can be ASKED what became
 * of a refund implements it next to `PaymentProvider`. It reads only - it never sends or re-sends.
 * It does not throw: any read problem answers `unknown`.
 */
export interface RefundOutcomeReader {
  readRefundOutcome(query: RefundOutcomeQuery): Promise<RefundOutcome>;
}

export function isRefundOutcomeReader<T extends object>(
  provider: T,
): provider is T & RefundOutcomeReader {
  return typeof (provider as Partial<RefundOutcomeReader>).readRefundOutcome === "function";
}
