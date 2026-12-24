import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RefundRefusedError } from "@platform/contracts";
import { logger } from "@platform/utils";
import {
  MINUTE,
  ReadingRefundProvider,
  refundHttpHarness,
  SECOND,
  type RefundHttpHarness,
  type SeededRefund,
} from "./testing/refund-http-harness";

/** Wave 3b-2a (T3): `POST /orders/:orderId/refund` over HTTP, state by state, with and without `attemptId`. */

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";

const unanswered = () => {
  throw new Error("socket hang up");
};
const refused = () => {
  throw new RefundRefusedError("card closed");
};

let h: RefundHttpHarness;
let orderId: string;
let paymentIntentId: string;

async function start(provider?: ReadingRefundProvider): Promise<void> {
  h = await refundHttpHarness(provider);
  ({ orderId, paymentIntentId } = await h.paidOrder());
}

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  await start();
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

const keyOf = (attemptId: string) => `${orderId}:order-refund:${attemptId}`;
const press = (body?: unknown, headers?: Record<string, string>) =>
  h.send("POST", `/orders/${orderId}/refund`, { body, ...(headers ? { headers } : {}) });
const seed = (refund: SeededRefund) => h.seedRefund(paymentIntentId, refund);
const refundsOf = async () => (await h.intentOf(paymentIntentId)).refunds;

describe("a new refund", () => {
  it("O1 stores the attempt's own key, sends once and records it on the order", async () => {
    const answer = await press({ attemptId: A });

    const [row] = await refundsOf();
    expect(row?.idempotencyKey).toBe(keyOf(A));
    expect(answer).toEqual({
      status: 200,
      body: {
        orderId,
        status: "payment_received",
        refundId: row?.id.toString(),
        refundedMinor: 1000,
      },
    });
    expect(h.provider.refunds).toHaveLength(1);
    expect(await h.recordsOf(orderId)).toMatchObject([{ amountMinor: 1000 }]);
  });

  it.each([
    ["no body", undefined],
    ["{}", {}],
  ])("O2 %s keeps the numbered key", async (_name, body) => {
    expect((await press(body)).status).toBe(200);
    expect((await refundsOf()).map((row) => row.idempotencyKey)).toEqual([keyOf("0")]);
  });

  it("O13 an unanswered refund: 202 with an attemptId, exactly these fields, nothing recorded", async () => {
    h.provider.onRefund = unanswered;

    const answer = await press({ attemptId: A });

    const [row] = await refundsOf();
    expect(answer).toEqual({
      status: 202,
      body: {
        state: "unconfirmed",
        refundId: row?.id.toString(),
        amountMinor: 1000,
        currency: "EGP",
      },
    });
    expect(row?.status).toBe("pending");
    expect(await h.recordsOf(orderId)).toEqual([]);
  });

  it("O13 an unanswered refund without an attemptId is a 409, never a 2xx", async () => {
    h.provider.onRefund = unanswered;
    expect(await press()).toMatchObject({ status: 409, body: { code: "REFUND_UNCONFIRMED" } });
    expect(await h.recordsOf(orderId)).toEqual([]);
  });

  it.each([{ attemptId: A }, undefined])("O14 a refused refund is a 409 (%j)", async (body) => {
    h.provider.onRefund = refused;
    expect(await press(body)).toMatchObject({ status: 409, body: { code: "REFUND_REFUSED" } });
    expect((await refundsOf()).map((row) => row.status)).toEqual(["failed"]);
    expect(await h.recordsOf(orderId)).toEqual([]);
  });
});

describe("an attempt that already has a refund", () => {
  it("O3 completed: the same answer, nothing sent, one record", async () => {
    const first = await press({ attemptId: A });
    const again = await press({ attemptId: A });

    expect(again).toEqual(first);
    expect(again.status).toBe(200);
    expect(h.provider.refunds).toHaveLength(1);
    expect(await h.recordsOf(orderId)).toHaveLength(1);
  });

  it("O4 completed but missing on the order: the repeat records it", async () => {
    const refundId = await seed({ key: keyOf(A), sentAgoMs: SECOND, settled: "completed" });

    expect(await press({ attemptId: A })).toMatchObject({
      status: 200,
      body: { refundId, refundedMinor: 1000 },
    });

    expect(h.provider.refunds).toHaveLength(0);
    expect(await h.recordsOf(orderId)).toMatchObject([{ amountMinor: 1000 }]);
  });

  it("O5 completed for part of the payment: answers that part, does not refund the rest", async () => {
    await seed({ key: keyOf(A), amountMinor: 400, sentAgoMs: SECOND, settled: "completed" });

    expect(await press({ attemptId: A })).toMatchObject({
      status: 200,
      body: { refundedMinor: 400 },
    });
    expect(h.provider.refunds).toHaveLength(0);
    expect(await refundsOf()).toHaveLength(1);
  });

  it("O6 failed: 409 REFUND_REFUSED, nothing sent, no new row", async () => {
    await seed({ key: keyOf(A), sentAgoMs: SECOND, settled: "failed" });
    expect(await press({ attemptId: A })).toEqual({
      status: 409,
      body: {
        code: "REFUND_REFUSED",
        message: "The payment provider refused the refund. No money was returned.",
      },
    });
    expect(h.provider.refunds).toHaveLength(0);
    expect(await refundsOf()).toHaveLength(1);
  });

  it("O7 / O8 after a failed one, another attempt or no body starts a new refund", async () => {
    await seed({ key: keyOf(A), sentAgoMs: SECOND, settled: "failed" });
    h.provider.onRefund = refused;
    expect((await press({ attemptId: B })).status).toBe(409);
    h.provider.onRefund = () => {};
    expect((await press()).status).toBe(200);
    expect((await refundsOf()).map((row) => row.idempotencyKey)).toEqual([
      keyOf(A),
      keyOf(B),
      keyOf("2"),
    ]);
  });

  it("O9 / O10 sent and unconfirmed: 202 for its own attempt, 409 without a body, nothing sent", async () => {
    const refundId = await seed({ key: keyOf(A), sentAgoMs: SECOND });

    expect(await press({ attemptId: A })).toEqual({
      status: 202,
      body: { state: "unconfirmed", refundId, amountMinor: 1000, currency: "EGP" },
    });
    expect(await press()).toMatchObject({
      status: 409,
      body: { code: "REFUND_UNCONFIRMED", refundId },
    });
    expect(h.provider.refunds).toHaveLength(0);
  });

  it.each([
    ["completed", 200, "refundedMinor"],
    ["refused", 409, "code"],
  ] as const)(
    "a provider that can say it was %s settles the repeat (%i)",
    async (outcome, status, field) => {
      await h.close();
      const provider = new ReadingRefundProvider();
      provider.outcome = outcome;
      await start(provider);
      await seed({ key: keyOf(A), sentAgoMs: SECOND });

      const answer = await press({ attemptId: A });

      expect(answer.status).toBe(status);
      expect(answer.body[field]).toBe(outcome === "completed" ? 1000 : "REFUND_REFUSED");
      expect(provider.reads).toHaveLength(1);
      expect(provider.refunds).toHaveLength(0);
      expect(await h.recordsOf(orderId)).toHaveLength(outcome === "completed" ? 1 : 0);
    },
  );

  it.each([{ attemptId: A }, undefined])(
    "O15 / O17 reserved and never sent: sends it now with its own key and amount (%j)",
    async (body) => {
      const refundId = await seed({ key: keyOf(A), amountMinor: 400 });

      expect(await press(body)).toMatchObject({
        status: 200,
        body: { refundId, refundedMinor: 400 },
      });
      expect(h.provider.refunds).toMatchObject([{ amountMinor: 400 }]);
      expect(await refundsOf()).toHaveLength(1);
    },
  );

  it("O18 the attempt's letter case does not make a second attempt", async () => {
    expect(A.toUpperCase()).not.toBe(A);
    const first = await press({ attemptId: A.toUpperCase() });
    expect(await press({ attemptId: A })).toEqual(first);
    expect((await refundsOf()).map((row) => row.idempotencyKey)).toEqual([keyOf(A)]);
  });
});

describe("another refund is open on the payment", () => {
  it.each([
    ["another attempt", () => keyOf(A)],
    ["a return", () => "11111111-0000-4000-8000-000000000001:refund"],
    ["the payments route", () => "staff-key-1"],
  ])(
    "O11 / O12 unconfirmed refund of %s: 409 REFUND_UNCONFIRMED before the balance is looked at",
    async (_name, key) => {
      const refundId = await seed({ key: key(), sentAgoMs: SECOND });

      const answer = await press({ attemptId: B });

      expect(answer).toMatchObject({
        status: 409,
        body: { code: "REFUND_UNCONFIRMED", refundId, amountMinor: 1000, currency: "EGP" },
      });
      expect(await press()).toMatchObject({ status: 409, body: { code: "REFUND_UNCONFIRMED" } });
      expect(h.provider.refunds).toHaveLength(0);
      expect(await refundsOf()).toHaveLength(1);
    },
  );

  it("O12 also when it is only part of the payment and money is left", async () => {
    await seed({ key: "staff-key-1", amountMinor: 400, sentAgoMs: SECOND });
    expect(await press({ attemptId: B })).toMatchObject({
      status: 409,
      body: { code: "REFUND_UNCONFIRMED", amountMinor: 400 },
    });
    expect(await refundsOf()).toHaveLength(1);
  });

  it("O16 never sent: holds the money for 60 s, then a new attempt goes through and fails it", async () => {
    const first = await seed({ key: keyOf(A), reservedAgoMs: 59 * SECOND });

    expect(await press({ attemptId: B })).toMatchObject({
      status: 409,
      body: { code: "REFUND_UNCONFIRMED", refundId: first },
    });
    expect(h.provider.refunds).toHaveLength(0);

    h.advance(SECOND);
    const answer = await press({ attemptId: B });

    expect(answer).toMatchObject({ status: 200, body: { refundedMinor: 1000 } });
    expect(h.provider.refunds).toHaveLength(1);
    expect((await refundsOf()).map((row) => [row.idempotencyKey, row.status])).toEqual([
      [keyOf(A), "failed"],
      [keyOf(B), "completed"],
    ]);
  });

  it("nothing left and nothing open is still NOT_REFUNDABLE", async () => {
    await seed({ key: "staff-key-1", sentAgoMs: MINUTE, settled: "completed" });
    expect(await press({ attemptId: A })).toMatchObject({
      status: 409,
      body: { code: "NOT_REFUNDABLE" },
    });
  });
});

describe("orders whose refund is only a record", () => {
  it("O19 cash on delivery: recorded once, never sent, never unconfirmed", async () => {
    ({ orderId, paymentIntentId } = await h.paidOrder("cod"));
    h.provider.onRefund = unanswered;

    const first = await press({ attemptId: A });

    expect(first).toMatchObject({ status: 200, body: { refundedMinor: 1000 } });
    expect(await press({ attemptId: A })).toEqual(first);
    expect(h.provider.refunds).toHaveLength(0);
    expect(await h.recordsOf(orderId)).toHaveLength(1);
  });

  it("O20 an order without a linked payment keeps today's path", async () => {
    const placed = await h.send("POST", "/orders", {
      body: {
        customerRef: "customer-1",
        currency: "EGP",
        items: [{ productId: "p-1", name: "Toy", unitPriceAmountMinor: 1000, quantity: 1 }],
        shippingAddress: { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" },
      },
    });
    orderId = placed.body["orderId"] as string;
    const legacy = vi.spyOn(h.orders, "refund");

    const answer = await press({ attemptId: A });

    expect(answer).toMatchObject({ status: 409, body: { code: "NOT_REFUNDABLE" } });
    expect(legacy).not.toHaveBeenCalled();
    expect(h.provider.refunds).toHaveLength(0);
  });
});

describe("the request itself", () => {
  it.each([
    { attemptId: "x" },
    { attemptId: 1 },
    { attemptId: "" },
    { attemptId: null },
    { attemptId: A, amountMinor: 5 },
    [],
  ])("a malformed body is a 422 and refunds nothing: %j", async (body) => {
    expect((await press(body)).status).toBe(422);
    expect(h.provider.refunds).toHaveLength(0);
    expect(await refundsOf()).toHaveLength(0);
  });

  it("the same Idempotency-Key header gets today's state, not a stored answer (M7)", async () => {
    const header = { "idempotency-key": "press-1" };
    h.provider.onRefund = unanswered;
    expect((await press({ attemptId: A }, header)).status).toBe(202);

    const intent = await h.intentOf(paymentIntentId);
    const refundId = intent.refunds[0]!.id.toString();
    intent.completeRefund(refundId, "00000000-0000-4000-8000-0000000000ff", new Date());

    expect(await press({ attemptId: A }, header)).toMatchObject({
      status: 200,
      body: { refundId },
    });
    expect(h.provider.refunds).toHaveLength(1);
  });

  it("operators may refund an order; viewers may not", async () => {
    const as = (role: "operator" | "viewer") =>
      h.send("POST", `/orders/${orderId}/refund`, { role, body: { attemptId: A } });
    expect((await as("viewer")).status).toBe(403);
    expect(await refundsOf()).toHaveLength(0);
    expect((await as("operator")).status).toBe(200);
  });
});
