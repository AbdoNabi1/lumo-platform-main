import { describe, expect, it } from "vitest";
import { BusinessRuleError, Money, UniqueEntityId } from "@platform/domain";
import { RefundTransitioned } from "./events/refund-transitioned.event";
import { PaymentIntent } from "./payment-intent";
import {
  Refund,
  refundHoldsCapacity,
  type RefundSettlementFields,
  type RefundStatus,
} from "./refund";
import {
  RefundNotPaidError,
  RefundNotSettleableError,
  RefundUnconfirmedError,
} from "./refund-errors";
import { PspToken } from "./value-objects/psp-token";

/** Wave 3b-2a (T2b): who may send a refund, what still holds money, and how staff settle one. */

const T0 = new Date("2026-12-01T10:00:00.000Z");
const at = (ms: number): Date => new Date(T0.getTime() + ms);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

function usd(amountMinor: number): Money {
  const result = Money.create(amountMinor, "USD");
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

/** A captured 1000 USD intent with no events pending. */
function captured(): PaymentIntent {
  const intent = PaymentIntent.create(UniqueEntityId.from("pi-1"), "order-1", usd(1000), "stripe");
  const token = PspToken.create("tok_1");
  if (!token.ok) throw new Error("invalid fixture");
  intent.capture(token.value, "evt-capture", T0);
  intent.pullDomainEvents();
  return intent;
}

/** Reserves at T0 (never sent) and drops the event. */
function reserve(intent: PaymentIntent, id: string, amount: number, key = id): Refund {
  const { refund } = intent.requestRefund(usd(amount), id, T0, key);
  intent.pullDomainEvents();
  return refund;
}

/** Reserves and claims: a sent, unconfirmed refund. */
function send(intent: PaymentIntent, id: string, amount: number, sentAt = T0): Refund {
  const refund = reserve(intent, id, amount);
  expect(intent.markSent(id, sentAt)).toBe(true);
  return refund;
}

const refundEvents = (intent: PaymentIntent): RefundTransitioned[] =>
  intent.pullDomainEvents().filter((e): e is RefundTransitioned => e instanceof RefundTransitioned);

function refundWith(status: RefundStatus, fields?: RefundSettlementFields): Refund {
  return Refund.create(UniqueEntityId.from("r-1"), usd(100), T0, status, "k", fields);
}

describe("Refund - sent, unconfirmed, settleable", () => {
  it.each([
    ["pending, never sent", "pending", undefined, false],
    ["pending, sent", "pending", T0, true],
    ["completed, sent", "completed", T0, false],
    ["failed, sent", "failed", T0, false],
  ] as const)("%s -> unconfirmed %s", (_name, status, sentAt, expected) => {
    expect(refundWith(status, { sentAt }).isUnconfirmed).toBe(expected);
  });

  it("can be settled by staff only 10 minutes after it was sent", () => {
    const refund = refundWith("pending", { sentAt: T0 });
    expect(refund.canSettle(at(10 * MINUTE - 1))).toBe(false);
    expect(refund.canSettle(at(10 * MINUTE))).toBe(true);
    expect(refundWith("pending").canSettle(at(60 * MINUTE))).toBe(false);
    expect(refundWith("completed", { sentAt: T0 }).canSettle(at(60 * MINUTE))).toBe(false);
  });

  it("markSent stamps a never-sent pending refund once", () => {
    const refund = refundWith("pending");
    refund.markSent(at(5));
    expect(refund.sentAt).toEqual(at(5));
    expect(() => refund.markSent(at(6))).toThrow(BusinessRuleError);
    expect(refund.sentAt).toEqual(at(5));
  });

  it.each(["completed", "failed"] as const)("markSent refuses a %s refund", (status) => {
    const refund = refundWith(status);
    expect(() => refund.markSent(T0)).toThrow(BusinessRuleError);
    expect(refund.sentAt).toBeUndefined();
  });

  it("markFailed stores the reason, cut to 500 characters", () => {
    const refund = refundWith("pending");
    refund.markFailed("x".repeat(501));
    expect(refund.status).toBe("failed");
    expect(refund.failureReason).toBe("x".repeat(500));
  });

  it("records who settled it, when and why", () => {
    const refund = refundWith("pending", { sentAt: T0 });
    refund.recordStaffSettlement("staff-1", "seen in the dashboard", at(11 * MINUTE));
    expect(refund.settledBy).toBe("staff-1");
    expect(refund.settlementNote).toBe("seen in the dashboard");
    expect(refund.settledAt).toEqual(at(11 * MINUTE));
  });
});

describe("refundHoldsCapacity (N5)", () => {
  const row = (status: string, sentAt?: Date | null) => ({ status, occurredAt: T0, sentAt });

  it.each([
    ["failed", row("failed"), 0, false],
    ["failed but sent", row("failed", T0), 0, false],
    ["completed", row("completed"), 60 * MINUTE, true],
    ["sent, however old", row("pending", T0), 60 * MINUTE, true],
    ["never sent, 59.999 s old", row("pending"), MINUTE - 1, true],
    ["never sent, 60 s old", row("pending"), MINUTE, false],
    ["never sent (null column), 60 s old", row("pending", null), MINUTE, false],
    ["never sent (null column), young", row("pending", null), SECOND, true],
    ["a status it does not know", row("other"), 60 * MINUTE, true],
  ])("%s -> %s", (_name, refund, age, expected) => {
    expect(refundHoldsCapacity(refund, at(age))).toBe(expected);
  });

  it("refundableMinorAt follows it, while refundableMinor still counts every unfailed row", () => {
    const intent = captured();
    reserve(intent, "stale", 300);
    send(intent, "sent", 200);
    expect(intent.refundableMinorAt(at(MINUTE - 1))).toBe(500);
    expect(intent.refundableMinorAt(at(MINUTE))).toBe(800);
    expect(intent.refundableMinor).toBe(500);
  });
});

describe("requestRefund - a key that already exists", () => {
  it("a failed refund's key answers REFUND_REFUSED", () => {
    const intent = captured();
    reserve(intent, "r-1", 400, "k-1");
    intent.failRefund("r-1", "evt-f", T0, "declined");
    expect(() => intent.requestRefund(usd(400), "r-2", T0, "k-1")).toThrow(RefundNotPaidError);
  });

  it("another amount is still the amount refusal, even on a failed key", () => {
    const intent = captured();
    reserve(intent, "r-1", 400, "k-1");
    intent.failRefund("r-1", "evt-f", T0, "declined");
    expect(() => intent.requestRefund(usd(401), "r-2", T0, "k-1")).toThrow(/different amount/);
  });
});

describe("requestRefund - one open refund per payment (M6)", () => {
  it.each([
    ["with a new key", "k-2"],
    ["with no key", undefined],
  ])("refuses another refund %s while one is sent and unconfirmed", (_name, key) => {
    const intent = captured();
    send(intent, "r-1", 400);
    expect(() => intent.requestRefund(usd(100), "r-2", at(SECOND), key)).toThrow(
      RefundUnconfirmedError,
    );
    expect(intent.refunds).toHaveLength(1);
  });

  it("says unconfirmed, not 'exceeds', when the open refund holds everything", () => {
    const intent = captured();
    send(intent, "r-1", 1000);
    expect(() => intent.requestRefund(usd(1), "r-2", at(SECOND), "k-2")).toThrow(
      RefundUnconfirmedError,
    );
  });

  it("never blocks the open refund's own key", () => {
    const intent = captured();
    send(intent, "r-1", 400);
    const replay = intent.requestRefund(usd(400), "r-2", at(SECOND), "r-1");
    expect(replay.isNew).toBe(false);
    expect(replay.refund.id.toString()).toBe("r-1");
  });

  it("does not count a reservation that was never sent", () => {
    const intent = captured();
    reserve(intent, "r-1", 400);
    expect(intent.requestRefund(usd(600), "r-2", at(SECOND), "k-2").isNew).toBe(true);
  });

  it.each(["completed", "failed"])("does not count a %s refund that was sent", (outcome) => {
    const intent = captured();
    send(intent, "r-1", 400);
    if (outcome === "completed") intent.completeRefund("r-1", "evt-c", T0);
    else intent.failRefund("r-1", "evt-f", T0, "declined");
    expect(intent.requestRefund(usd(100), "r-2", at(SECOND), "k-2").isNew).toBe(true);
  });
});

describe("requestRefund - a never-sent reservation stops holding money after 60 s (N5)", () => {
  it("settles the stale row as failed and frees its amount for the new key", () => {
    const intent = captured();
    reserve(intent, "stale", 1000);

    const { isNew } = intent.requestRefund(usd(1000), "r-2", at(MINUTE), "k-2");

    expect(isNew).toBe(true);
    const stale = intent.findRefund("stale")!;
    expect(stale.status).toBe("failed");
    expect(stale.failureReason).toBe("never sent: abandoned");
    const events = refundEvents(intent);
    expect(events.map((e) => [e.data.state, e.data.refundId])).toEqual([
      ["failed", "stale"],
      ["requested", "r-2"],
    ]);
    // The released row's event has an id of its own: it must not collide with the new reservation's.
    expect(events[0]!.eventId).not.toBe("r-2");
    expect(events[0]!.eventId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  });

  it("releases every stale row, each with its own event id, even when capacity would do", () => {
    const intent = captured();
    reserve(intent, "stale-1", 100);
    reserve(intent, "stale-2", 100);

    intent.requestRefund(usd(100), "r-3", at(MINUTE), "k-3");

    expect(intent.refunds.map((r) => r.status)).toEqual(["failed", "failed", "pending"]);
    const ids = refundEvents(intent).map((e) => e.eventId);
    expect(new Set(ids).size).toBe(3);
  });

  it("keeps a reservation younger than 60 s: its amount is still taken", () => {
    const intent = captured();
    reserve(intent, "young", 1000);
    expect(() => intent.requestRefund(usd(1), "r-2", at(MINUTE - 1), "k-2")).toThrow(/exceeds/);
    expect(intent.findRefund("young")!.status).toBe("pending");
  });

  it("leaves the stale row for its own key, which may still claim and send it", () => {
    const intent = captured();
    reserve(intent, "stale", 400, "k-1");
    const replay = intent.requestRefund(usd(400), "r-2", at(2 * MINUTE), "k-1");
    expect(replay.isNew).toBe(false);
    expect(replay.refund.status).toBe("pending");
    expect(refundEvents(intent)).toEqual([]);
  });

  it("releases nothing but never-sent pending rows", () => {
    const intent = captured();
    reserve(intent, "done", 100);
    intent.completeRefund("done", "evt-c", T0);
    reserve(intent, "refused", 100);
    intent.failRefund("refused", "evt-f", T0, "declined");
    intent.pullDomainEvents();

    intent.requestRefund(usd(100), "r-2", at(60 * MINUTE), "k-2");

    expect(intent.findRefund("done")!.status).toBe("completed");
    expect(intent.findRefund("refused")!.failureReason).toBe("declined");
    expect(refundEvents(intent).map((e) => e.data.state)).toEqual(["requested"]);
  });
});

describe("markSent - the claim", () => {
  it("is taken once; a second claim answers false and keeps the first time", () => {
    const intent = captured();
    reserve(intent, "r-1", 400);
    expect(intent.markSent("r-1", at(1))).toBe(true);
    expect(intent.markSent("r-1", at(2))).toBe(false);
    expect(intent.findRefund("r-1")!.sentAt).toEqual(at(1));
    expect(intent.pullDomainEvents()).toEqual([]);
  });

  it("refuses an unknown or settled refund", () => {
    const intent = captured();
    expect(() => intent.markSent("nope", T0)).toThrow(BusinessRuleError);
    reserve(intent, "r-1", 400);
    intent.completeRefund("r-1", "evt-c", T0);
    expect(() => intent.markSent("r-1", T0)).toThrow(BusinessRuleError);
    // Settled after being sent: still a refusal, not the quiet "someone else has it".
    send(intent, "r-2", 100);
    intent.completeRefund("r-2", "evt-c2", T0);
    expect(() => intent.markSent("r-2", T0)).toThrow(BusinessRuleError);
  });

  it("refuses the second of two reservations once the first is sent (M6 at claim time)", () => {
    const intent = captured();
    reserve(intent, "r-1", 300);
    reserve(intent, "r-2", 300);
    expect(intent.markSent("r-1", T0)).toBe(true);
    expect(() => intent.markSent("r-2", T0)).toThrow(RefundUnconfirmedError);
    expect(intent.findRefund("r-2")!.sentAt).toBeUndefined();
  });
});

describe("failRefund", () => {
  it("stores why it failed", () => {
    const intent = captured();
    reserve(intent, "r-1", 400);
    intent.failRefund("r-1", "evt-f", T0, "provider refused: no balance");
    expect(intent.findRefund("r-1")!.failureReason).toBe("provider refused: no balance");
  });
});

describe("unconfirmedRefund", () => {
  it("is the sent, unsettled refund, if any", () => {
    const intent = captured();
    reserve(intent, "never-sent", 100);
    expect(intent.unconfirmedRefund).toBeUndefined();
    send(intent, "sent", 100);
    expect(intent.unconfirmedRefund?.id.toString()).toBe("sent");
  });
});

describe("settleByStaff (M5)", () => {
  const by = { actorId: "staff-1", note: "seen in the dashboard" };
  const LATE = at(10 * MINUTE);

  it("paid completes it, records who and why, and emits completed", () => {
    const intent = captured();
    send(intent, "r-1", 400);

    intent.settleByStaff("r-1", "paid", by, "evt-s", LATE);

    const refund = intent.findRefund("r-1")!;
    expect(refund.status).toBe("completed");
    expect(refund.settledBy).toBe("staff-1");
    expect(refund.settlementNote).toBe("seen in the dashboard");
    expect(refund.settledAt).toEqual(LATE);
    expect(refund.failureReason).toBeUndefined();
    expect(intent.status.value).toBe("partially_refunded");
    expect(refundEvents(intent).map((e) => e.data.state)).toEqual(["completed"]);
  });

  it("not_paid fails it, frees the amount and keeps the intent's status", () => {
    const intent = captured();
    send(intent, "r-1", 400);

    intent.settleByStaff("r-1", "not_paid", by, "evt-s", LATE);

    const refund = intent.findRefund("r-1")!;
    expect(refund.status).toBe("failed");
    expect(refund.failureReason).toBe("staff: not paid");
    expect(refund.settledBy).toBe("staff-1");
    expect(intent.refundableMinor).toBe(1000);
    expect(intent.status.value).toBe("captured");
    expect(refundEvents(intent).map((e) => e.data.state)).toEqual(["failed"]);
  });

  it.each([
    [
      "sent less than 10 minutes ago",
      (i: PaymentIntent) => void send(i, "r-1", 400),
      10 * MINUTE - 1,
    ],
    ["never sent", (i: PaymentIntent) => void reserve(i, "r-1", 400), 60 * MINUTE],
    [
      "already completed",
      (i: PaymentIntent) => {
        send(i, "r-1", 400);
        i.completeRefund("r-1", "evt-c", T0);
      },
      60 * MINUTE,
    ],
    [
      "already failed",
      (i: PaymentIntent) => {
        send(i, "r-1", 400);
        i.failRefund("r-1", "evt-f", T0, "declined");
      },
      60 * MINUTE,
    ],
  ])("refuses a refund that is %s and writes nothing", (_name, arrange, age) => {
    const intent = captured();
    arrange(intent);
    intent.pullDomainEvents();
    const before = intent.findRefund("r-1")!.status;

    expect(() => intent.settleByStaff("r-1", "not_paid", by, "evt-s", at(age))).toThrow(
      RefundNotSettleableError,
    );

    expect(intent.findRefund("r-1")!.status).toBe(before);
    expect(intent.findRefund("r-1")!.settledBy).toBeUndefined();
    expect(intent.pullDomainEvents()).toEqual([]);
  });
});
