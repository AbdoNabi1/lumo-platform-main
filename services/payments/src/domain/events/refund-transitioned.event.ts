import { DomainEvent, type DomainEventProps } from "@platform/domain";

export type RefundState = "requested" | "completed" | "failed";

export interface RefundTransitionedData {
  readonly orderRef: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly state: RefundState;
  /** The Payments Refund entity id (`refund.id.toString()`) = the `payments.refunds.id` row. Stable across requested/completed/failed of ONE refund. */
  readonly refundId: string;
  /** The payment intent id (= the event's aggregate id), explicit so consumers need not read the envelope. */
  readonly paymentIntentId: string;
  /** The Refund's idempotency key (`Refund.idempotencyKey`) when it has one; consumers classify the refund source from it. */
  readonly refundKey?: string;
}

/** Raised on every refund-lifecycle step. The translator maps this to `payments.refund.<state>`. */
export class RefundTransitioned extends DomainEvent {
  readonly eventName = "refund.transitioned";
  readonly data: RefundTransitionedData;

  constructor(props: DomainEventProps, data: RefundTransitionedData) {
    super(props);
    this.data = data;
  }
}
