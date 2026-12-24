import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "@platform/utils";
import type {
  CheckRefundInput,
  SettleRefundInput,
} from "./application/payment-lifecycle.use-cases";
import { RefundTransitioned } from "./domain/events/refund-transitioned.event";
import { PaymentController, type PaymentControllerDeps } from "./interfaces/payment.controller";
import {
  barrier,
  harness,
  MINUTE,
  ReadingRefundProvider,
  seedCaptured,
  usd,
  type HarnessOptions,
} from "./test-support/refund-harness";
import { staticProviders } from "./test-support/static-provider-resolver";

/** Wave 3b-2a (T2b): staff settle a refund nobody confirmed (M5), and "check again" (N13). */

type Harness = ReturnType<typeof harness>;

const IDS = { tenantId: "tenant-a", paymentIntentId: "pi-1", refundId: "row-1" };
const BY_STAFF = { outcome: "paid" as const, note: "seen in the dashboard", actorId: "staff-9" };

afterEach(() => vi.restoreAllMocks());

/** A captured payment with `row-1` (400) reserved and, unless said otherwise, claimed at T0. */
async function open(options: HarnessOptions & { readonly claimed?: boolean } = {}) {
  const provider = (options.provider ?? new ReadingRefundProvider()) as ReadingRefundProvider;
  const h = harness({ ...options, provider });
  seedCaptured(h.store);
  const intent = await h.stored();
  intent.requestRefund(usd(400), "row-1", h.clock.now(), "k-1");
  if (options.claimed !== false) intent.markSent("row-1", h.clock.now());
  await h.store.save(intent, "tenant-a");
  h.store.events.length = 0;
  return { h, provider };
}

const settle = (h: Harness, input: Partial<SettleRefundInput> = {}) =>
  h.lifecycle.settleByStaff({ ...IDS, ...BY_STAFF, ...input });
const check = (h: Harness, input: Partial<CheckRefundInput> = {}) =>
  h.lifecycle.check({ ...IDS, ...input });

const summary = (result: Awaited<ReturnType<typeof settle>>) =>
  result.ok ? `${result.value.state} by ${result.value.settledBy}` : result.error.code;
const row = async (h: Harness) => (await h.rows())[0]!;
const states = (h: Harness) =>
  h.store.events.filter((e) => e instanceof RefundTransitioned).map((e) => e.data.state);
const settleAfter = async (options?: HarnessOptions) => {
  const made = await open(options);
  made.h.clock.advance(10 * MINUTE);
  return made;
};

describe("settleByStaff", () => {
  it("refuses 1 ms before 10 minutes, without asking the provider", async () => {
    const { h, provider } = await open();
    h.clock.advance(10 * MINUTE - 1);

    expect(summary(await settle(h))).toBe("REFUND_NOT_SETTLEABLE");

    expect(provider.reads).toEqual([]);
    expect((await row(h)).status).toBe("pending");
    expect(states(h)).toEqual([]);
  });

  it("paid at 10 minutes completes it: who, why and when are stored, one event, one mail", async () => {
    const { h, provider } = await settleAfter();

    const result = await settle(h, { note: "  seen in the dashboard  " });

    expect(result.ok && result.value).toEqual({
      paymentIntentId: "pi-1",
      status: "partially_refunded",
      refundId: "row-1",
      state: "completed",
      settledBy: "staff",
    });
    const stored = await row(h);
    expect(stored.status).toBe("completed");
    expect(stored.settledBy).toBe("staff-9");
    expect(stored.settlementNote).toBe("seen in the dashboard");
    expect(stored.settledAt).toEqual(h.clock.now());
    expect(stored.failureReason).toBeUndefined();
    expect(states(h)).toEqual(["completed"]);
    expect(h.ports.mails).toEqual([
      {
        kind: "refund_completed",
        refundId: "row-1",
        amountMinor: 400,
        currency: "USD",
        refundKey: "k-1",
      },
    ]);
    expect(provider.calls).toHaveLength(0);
  });

  it("not_paid fails it, frees the amount and sends no mail", async () => {
    const { h } = await settleAfter();

    expect(summary(await settle(h, { outcome: "not_paid" }))).toBe("refused by staff");

    const stored = await row(h);
    expect(stored.status).toBe("failed");
    expect(stored.failureReason).toBe("staff: not paid");
    expect((await h.stored()).refundableMinor).toBe(1000);
    expect(states(h)).toEqual(["failed"]);
    expect(h.ports.mails).toEqual([]);
  });

  it.each([
    ["completed", "not_paid", "completed"],
    ["refused", "paid", "failed"],
  ] as const)(
    "the provider saying %s wins over staff saying %s, and no person is recorded",
    async (says, outcome, status) => {
      const { h, provider } = await settleAfter();
      provider.answer = says;

      expect(summary(await settle(h, { outcome }))).toBe(`${says} by provider`);

      const stored = await row(h);
      expect(stored.status).toBe(status);
      expect(stored.settledBy).toBeUndefined();
      expect(stored.settlementNote).toBeUndefined();
      expect(stored.settledAt).toBeUndefined();
    },
  );

  it.each<[string, (provider: ReadingRefundProvider) => HarnessOptions]>([
    ["answers unknown", () => ({})],
    [
      "cannot be read",
      (provider) => {
        provider.onRead = () => {
          throw new Error("timeout");
        };
        return {};
      },
    ],
    [
      "can no longer be resolved",
      (provider) => ({
        deps: {
          providers: {
            ...staticProviders(provider),
            resolveForExisting: () => Promise.reject(new Error("credentials removed")),
          },
        },
      }),
    ],
  ])("staff decide when the provider %s", async (_name, arrange) => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const provider = new ReadingRefundProvider();
    const { h } = await settleAfter({ provider, ...arrange(provider) });

    expect(summary(await settle(h))).toBe("completed by staff");
  });

  it.each([
    ["an empty note", { note: "" }],
    ["a blank note", { note: "   " }],
    ["a note of 501 characters", { note: "x".repeat(501) }],
    ["no actor", { actorId: "" }],
    ["a blank actor", { actorId: "  " }],
  ])("rejects %s and writes nothing", async (_name, input) => {
    const { h, provider } = await settleAfter();

    expect(summary(await settle(h, input))).toBe("VALIDATION");

    expect(provider.reads).toEqual([]);
    expect((await row(h)).status).toBe("pending");
  });

  it.each([1, 500])("accepts a note of %i characters", async (length) => {
    const { h } = await settleAfter();
    expect(summary(await settle(h, { note: "x".repeat(length) }))).toBe("completed by staff");
    expect((await row(h)).settlementNote).toHaveLength(length);
  });

  it("refuses a refund that was never sent", async () => {
    const { h, provider } = await open({ claimed: false });
    h.clock.advance(60 * MINUTE);
    expect(summary(await settle(h))).toBe("REFUND_NOT_SETTLEABLE");
    expect(provider.reads).toEqual([]);
  });

  it.each(["paid", "not_paid"] as const)(
    "refuses a settled refund (then %s again), with no second event",
    async (outcome) => {
      const { h, provider } = await settleAfter();
      await settle(h, { outcome });
      h.store.events.length = 0;
      provider.reads.length = 0;

      expect(summary(await settle(h))).toBe("REFUND_NOT_SETTLEABLE");

      expect(provider.reads).toEqual([]);
      expect(states(h)).toEqual([]);
    },
  );

  it.each([
    ["an unknown refund", { refundId: "row-9" }],
    ["an unknown payment", { paymentIntentId: "pi-9" }],
    ["another tenant's payment", { tenantId: "tenant-b" }],
  ])("answers NOT_FOUND for %s", async (_name, input) => {
    const { h } = await settleAfter();
    expect(summary(await settle(h, input))).toBe("NOT_FOUND");
    expect((await row(h)).status).toBe("pending");
  });

  it("two staff with opposite answers: one wins, the other is refused, one event", async () => {
    const provider = new ReadingRefundProvider();
    const asked = barrier(2);
    const { h } = await settleAfter({ provider });
    provider.onRead = async () => {
      await asked();
      h.store.afterFind ??= barrier(2);
    };

    const results = await Promise.all([settle(h), settle(h, { outcome: "not_paid" })]);

    const won = results.filter((r) => r.ok);
    expect(won).toHaveLength(1);
    expect(results.map(summary)).toContain("REFUND_NOT_SETTLEABLE");
    expect(states(h)).toHaveLength(1);
  });
});

describe("check", () => {
  it.each([
    ["completed", "completed"],
    ["refused", "failed"],
  ] as const)(
    "settles a %s answer at once, without the 10-minute wait, and sends nothing",
    async (says, status) => {
      const { h, provider } = await open();
      provider.answer = says;

      expect(summary(await check(h))).toBe(`${says} by provider`);

      expect((await row(h)).status).toBe(status);
      expect(provider.calls).toHaveLength(0);
      expect(h.ports.mails).toHaveLength(says === "completed" ? 1 : 0);
    },
  );

  it("an unknown answer stays unconfirmed and writes nothing", async () => {
    const { h, provider } = await open();

    expect(summary(await check(h))).toBe("unconfirmed by none");

    expect(provider.reads).toHaveLength(1);
    expect((await row(h)).status).toBe("pending");
    expect(states(h)).toEqual([]);
  });

  it("does not ask about a refund that was never sent", async () => {
    const { h, provider } = await open({ claimed: false });
    provider.answer = "refused";

    expect(summary(await check(h))).toBe("unconfirmed by none");

    expect(provider.reads).toEqual([]);
    expect((await row(h)).status).toBe("pending");
  });

  it.each([
    ["staff paid it", "paid", "completed by staff"],
    ["staff said not paid", "not_paid", "refused by staff"],
  ] as const)("answers a row's state when %s, without asking", async (_name, outcome, expected) => {
    const { h, provider } = await settleAfter();
    await settle(h, { outcome });
    provider.reads.length = 0;

    expect(summary(await check(h))).toBe(expected);
    expect(provider.reads).toEqual([]);
  });

  it("answers a row the provider settled, and one that was never sent", async () => {
    const { h, provider } = await open();
    provider.answer = "completed";
    await check(h);
    expect(summary(await check(h))).toBe("completed by provider");

    const never = await open({ claimed: false });
    const intent = await never.h.stored();
    intent.failRefund("row-1", "evt-x", never.h.clock.now(), "never sent: provider unavailable");
    await never.h.store.save(intent, "tenant-a");
    expect(summary(await check(never.h))).toBe("refused by none");
  });

  it("answers the stored state when the row was failed while the provider was being asked (N8)", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const { h, provider } = await open();
    provider.answer = "completed";
    provider.onRead = async () => {
      const intent = await h.stored();
      intent.failRefund("row-1", "evt-x", h.clock.now(), "staff: not paid");
      await h.store.save(intent, "tenant-a");
    };

    expect(summary(await check(h))).toBe("refused by provider");

    expect((await row(h)).status).toBe("failed");
    expect(error).toHaveBeenCalledOnce();
  });

  it("answers NOT_FOUND for an unknown refund", async () => {
    const { h } = await open();
    expect(summary(await check(h, { refundId: "row-9" }))).toBe("NOT_FOUND");
  });
});

describe("PaymentController.settleRefund / checkRefund", () => {
  const controllerFor = (h: Harness) =>
    new PaymentController({
      refundPaymentLifecycle: h.lifecycle,
    } as unknown as PaymentControllerDeps);

  it("answers 200 for a not_paid settlement and 409 when it is too early", async () => {
    const { h } = await open();
    const controller = controllerFor(h);
    const input = { ...IDS, ...BY_STAFF, outcome: "not_paid" as const };

    const early = await controller.settleRefund(input);
    h.clock.advance(10 * MINUTE);
    const done = await controller.settleRefund(input);

    expect(early.status).toBe(409);
    expect(early.body).toMatchObject({ code: "REFUND_NOT_SETTLEABLE" });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ state: "refused", settledBy: "staff" });
  });

  it("checkRefund answers 200 with the state", async () => {
    const { h } = await open();
    const response = await controllerFor(h).checkRefund(IDS);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ state: "unconfirmed" });
  });
});
