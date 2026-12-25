import {
  NO_RETURN_REFUNDS,
  type PaymentsPort,
  type RefundRequestResult,
  type ReturnRefundAttempts,
} from "../application/ports";

/** TEST WIRING ONLY: `readRefunds` of a payment nobody has refunded anything on. */
export const readNoRefunds: PaymentsPort["readRefunds"] = (_orderRef, returnIds) =>
  Promise.resolve(new Map(returnIds.map((id) => [id, NO_RETURN_REFUNDS])));

/** TEST WIRING ONLY: a Payments port that answers what the test says and remembers what it was asked. */
export class ScriptedPaymentsPort implements PaymentsPort {
  readonly requests: {
    readonly orderRef: string;
    readonly amountMinor: number;
    readonly currency: string;
    readonly idempotencyKey: string;
    readonly tenantId: string;
  }[] = [];
  readonly reads: {
    readonly orderRef: string;
    readonly returnIds: readonly string[];
    readonly tenantId: string;
  }[] = [];
  /** What Payments holds for every return asked about; an `Error` makes the read fail. */
  refunds: Partial<ReturnRefundAttempts> | Error = {};
  /** What a request is answered; an `Error` is thrown. */
  answer: RefundRequestResult | Error = { state: "completed" };
  /** Runs inside the call, before it is answered. */
  onRequest: () => Promise<void> | void = () => undefined;

  readRefunds(
    orderRef: string,
    returnIds: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, ReturnRefundAttempts>> {
    this.reads.push({ orderRef, returnIds, tenantId });
    const held = this.refunds;
    if (held instanceof Error) return Promise.reject(held);
    return Promise.resolve(new Map(returnIds.map((id) => [id, { ...NO_RETURN_REFUNDS, ...held }])));
  }

  async requestRefund(
    orderRef: string,
    amountMinor: number,
    currency: string,
    idempotencyKey: string,
    tenantId: string,
  ): Promise<RefundRequestResult> {
    this.requests.push({ orderRef, amountMinor, currency, idempotencyKey, tenantId });
    await this.onRequest();
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }
}
