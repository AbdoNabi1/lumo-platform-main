import { describe, expect, it } from "vitest";
import { UniqueEntityId } from "@platform/domain";
import {
  RefundTransitioned,
  type RefundState,
  type RefundTransitionedData,
} from "../domain/events/refund-transitioned.event";
import { PaymentEventTranslator } from "./payment-event-translator";

const PAYMENT_INTENT_ID = "00000000-0000-4000-8000-000000000001";
const REFUND_ID = "00000000-0000-4000-8000-000000000002";
const COMPLETION_EVENT_ID = "00000000-0000-4000-8000-000000000003";

function refundEvent(state: RefundState, extra: Partial<RefundTransitionedData> = {}) {
  return new RefundTransitioned(
    {
      eventId: COMPLETION_EVENT_ID,
      aggregateId: UniqueEntityId.from(PAYMENT_INTENT_ID),
      occurredAt: new Date("2026-12-07T00:00:00.000Z"),
    },
    {
      orderRef: "00000000-0000-4000-8000-000000000004",
      amountMinor: 2500,
      currency: "EGP",
      state,
      refundId: REFUND_ID,
      paymentIntentId: PAYMENT_INTENT_ID,
      ...extra,
    },
  );
}

describe("PaymentEventTranslator — refund identity on payments.refund.*", () => {
  it("publishes refundId and paymentIntentId verbatim on payments.refund.completed (version 1)", () => {
    expect.hasAssertions();
    const descriptor = new PaymentEventTranslator().translate(refundEvent("completed"));

    expect(descriptor?.type).toBe("payments.refund.completed");
    expect(descriptor?.eventVersion).toBe(1);
    expect(descriptor?.aggregateType).toBe("payment_intent");
    expect(descriptor?.payload).toMatchObject({
      refundId: REFUND_ID,
      paymentIntentId: PAYMENT_INTENT_ID,
      amountMinor: 2500,
      currency: "EGP",
      state: "completed",
    });
    // The refund id is the Refund entity id, never the completion event's own id.
    expect((descriptor?.payload as RefundTransitionedData).refundId).not.toBe(COMPLETION_EVENT_ID);
  });

  it("publishes the refund key when the refund has one, and omits it otherwise", () => {
    expect.hasAssertions();
    const translator = new PaymentEventTranslator();

    const keyed = translator.translate(
      refundEvent("requested", { refundKey: "order-1:order-refund" }),
    );
    expect(keyed?.type).toBe("payments.refund.requested");
    expect((keyed?.payload as RefundTransitionedData).refundKey).toBe("order-1:order-refund");

    const unkeyed = translator.translate(refundEvent("failed"));
    expect(unkeyed?.type).toBe("payments.refund.failed");
    expect(Object.hasOwn(unkeyed?.payload as object, "refundKey")).toBe(false);
  });

  it("passes the event data object through unchanged (same reference, no re-mapping)", () => {
    expect.hasAssertions();
    const event = refundEvent("completed", {
      refundKey: "00000000-0000-4000-8000-000000000005:refund",
    });

    expect(new PaymentEventTranslator().translate(event)?.payload).toBe(event.data);
  });
});
