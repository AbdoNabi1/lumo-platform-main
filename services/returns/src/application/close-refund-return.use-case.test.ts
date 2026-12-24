import { beforeEach, describe, expect, it } from "vitest";
import { ReturnRefusalError } from "../domain/errors";
import { RefundDecision } from "../domain/value-objects/refund-decision";
import { acceptAll } from "../testing/accepted-return-fixture";
import {
  HARNESS_LINE_A,
  HARNESS_LINE_B,
  HARNESS_ORDER,
  HARNESS_RETURN,
  HARNESS_STAFF,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import { ScriptedPaymentsPort } from "../testing/scripted-payments-port";
import { FinishReturnRefund } from "./finish-return-refund.use-case";
import type { ReturnRefundAttempts } from "./ports";
import { AdvanceReturn, type AdvanceReturnInput } from "./return-lifecycle.use-cases";

const KEY = `${HARNESS_RETURN}:refund`;
const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const CASH = { note: "  cash given  ", actorId: HARNESS_STAFF };

/** A return with its resolution decided, on a clock the test moves; an hour has passed unless said otherwise. */
async function decided(
  outcome: "refund" | "replacement" | "repair" = "refund",
  sinceDecision = HOUR,
) {
  const h = lifecycleHarness();
  await h.seed("inspection_completed");
  const rr = await h.load();
  acceptAll(
    rr,
    [
      { orderItemRef: HARNESS_LINE_A, disposition: "restock" },
      { orderItemRef: HARNESS_LINE_B, disposition: "discard" },
    ],
    h.ids,
    h.clock,
  );
  let ms = h.clock.now().getTime();
  const clock = { now: () => new Date(ms) };
  const decision =
    outcome === "refund"
      ? RefundDecision.create("refund", 400, "EGP")
      : RefundDecision.create(outcome);
  if (!decision.ok) throw new Error("fixture");
  rr.decideResolution(decision.value, h.ids.generate(), clock.now());
  await h.repository.save(rr, HARNESS_TENANT);
  h.notified.length = 0;
  ms += sinceDecision;

  const payments = new ScriptedPaymentsPort();
  const deps = { ...h.deps, clock, paymentsPort: payments };
  const advance = new AdvanceReturn(deps);
  const close = (input: Partial<AdvanceReturnInput> = {}) =>
    advance.execute({
      tenantId: HARNESS_TENANT,
      returnId: HARNESS_RETURN,
      toStatus: "closed",
      ...input,
    });
  const finish = () =>
    new FinishReturnRefund(deps).execute({
      tenantId: HARNESS_TENANT,
      returnId: HARNESS_RETURN,
      actorId: HARNESS_STAFF,
    });
  return {
    h,
    payments,
    close,
    finish,
    clock,
    wait: (by: number) => {
      ms += by;
    },
  };
}

const codeOf = (result: Awaited<ReturnType<AdvanceReturn["execute"]>>) => {
  if (result.ok) return result.value.status;
  return result.error instanceof ReturnRefusalError ? result.error.refusalCode : result.error.code;
};

type Held = Partial<ReturnRefundAttempts>;
const COMPLETED: Held = { settlement: "completed", attempts: 1 };
const UNCONFIRMED: Held = { settlement: "unconfirmed", openKey: KEY, attempts: 1 };
const REFUSED: Held = { settlement: "refused", attempts: 1 };
const UNSENT_FRESH: Held = { openKey: KEY, openMayStillBeSent: true, attempts: 1 };
const UNSENT_STALE: Held = { openKey: KEY, attempts: 1 };

describe("closing a return whose refund was decided", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("closes once the refund is paid, asking Payments about this return", async () => {
    const { h, payments, close } = await decided();
    payments.refunds = COMPLETED;
    expect(codeOf(await close())).toBe("closed");
    expect((await h.load()).status.value).toBe("closed");
    expect(h.notified).toEqual(["closed"]);
    expect(payments.reads).toEqual([
      { orderRef: HARNESS_ORDER, returnIds: [HARNESS_RETURN], tenantId: HARNESS_TENANT },
    ]);
    expect(payments.requests).toEqual([]);
  });

  it.each<[string, Held]>([
    ["no refund", {}],
    ["a refused one", REFUSED],
    ["an unconfirmed one", UNCONFIRMED],
    ["one just about to be sent", UNSENT_FRESH],
    ["one never sent", UNSENT_STALE],
  ])("does not close on %s: nothing changes and nothing is announced", async (_name, refunds) => {
    const { h, payments, close } = await decided();
    payments.refunds = refunds;
    const [version, events] = [(await h.load()).version, h.outboxTypes().length];
    expect(codeOf(await close())).toBe("RETURN_REFUND_NOT_COMPLETED");
    const stored = await h.load();
    expect(stored.status.value).toBe("refund_requested");
    expect(stored.version).toBe(version);
    expect(h.outboxTypes()).toHaveLength(events);
    expect(h.notified).toEqual([]);
  });

  it("does not close when Payments cannot be read", async () => {
    const { h, payments, close } = await decided();
    payments.refunds = new Error("payments are down");
    await expect(close()).rejects.toThrow("payments are down");
    await expect(close({ withoutRefund: CASH })).rejects.toThrow("payments are down");
    expect((await h.load()).status.value).toBe("refund_requested");
  });

  describe("without a refund", () => {
    it.each<[string, Held]>([
      ["no refund", {}],
      ["a refused one", REFUSED],
      ["one never sent, no longer held", UNSENT_STALE],
    ])("closes on %s, and keeps who decided it, when and why", async (_name, refunds) => {
      const { h, payments, close, clock } = await decided();
      payments.refunds = refunds;
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("closed");
      const stored = await h.load();
      expect(stored.status.value).toBe("closed");
      expect(stored.storedDecision["closedWithoutRefund"]).toEqual({
        actorId: HARNESS_STAFF,
        note: "cash given",
        at: clock.now().toISOString(),
      });
      expect(stored.refundDecision?.amountMinor).toBe(400);
      expect(h.notified).toEqual(["closed"]);
      expect(payments.requests).toEqual([]);
    });

    it.each<[string, Held]>([
      ["unconfirmed", UNCONFIRMED],
      ["just about to be sent", UNSENT_FRESH],
    ])("never closes while the refund is %s", async (_name, refunds) => {
      const { h, payments, close } = await decided();
      payments.refunds = refunds;
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("REFUND_UNCONFIRMED");
      expect((await h.load()).status.value).toBe("refund_requested");
    });

    it("a paid refund closes normally: nothing says it was closed without one", async () => {
      const { h, payments, close } = await decided();
      payments.refunds = COMPLETED;
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("closed");
      expect((await h.load()).storedDecision["closedWithoutRefund"]).toBeUndefined();
    });

    it.each([
      [59, "REFUND_UNCONFIRMED"],
      [60, "closed"],
    ])("%i s after the decision, with no refund recorded yet: %s", async (seconds, expected) => {
      const { close } = await decided("refund", seconds * SECOND);
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe(expected);
    });

    it("does not wait after the decision's own refund was refused", async () => {
      const { payments, close } = await decided("refund", SECOND);
      payments.refunds = REFUSED;
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("closed");
    });

    it.each<[string, Held, Held]>([
      ["a new attempt not recorded yet", REFUSED, REFUSED],
      ["an old unsent one being sent now", UNSENT_STALE, UNSENT_STALE],
    ])("waits for a Finish in progress: %s", async (_name, before, during) => {
      const { payments, close, finish, wait } = await decided();
      payments.refunds = before;
      let answer: string | undefined;
      payments.onRequest = async () => {
        payments.refunds = during;
        answer = codeOf(await close({ withoutRefund: CASH }));
      };
      await finish();
      expect(answer).toBe("REFUND_UNCONFIRMED");
      wait(60 * SECOND);
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("closed");
    });

    it("does not wait once the Finish's own attempt was refused", async () => {
      const { payments, close, finish } = await decided();
      payments.refunds = REFUSED;
      payments.answer = { state: "refused" };
      await finish();
      payments.refunds = { settlement: "refused", attempts: 2 };
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("closed");
    });

    it("sees a Finish that starts while Payments is being read", async () => {
      const { h, payments, close, finish } = await decided();
      const read = payments.readRefunds.bind(payments);
      payments.readRefunds = async (...args) => {
        const refunds = await read(...args);
        payments.readRefunds = read;
        await finish();
        return refunds;
      };
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("REFUND_UNCONFIRMED");
      expect((await h.load()).status.value).toBe("refund_requested");
    });

    it.each([
      { note: "", actorId: HARNESS_STAFF },
      { note: "   ", actorId: HARNESS_STAFF },
      { note: "x".repeat(501), actorId: HARNESS_STAFF },
      { note: "cash given", actorId: "" },
      { note: "cash given" } as unknown as { note: string; actorId: string },
    ])("needs a person and a reason: %j", async (withoutRefund) => {
      const { h, payments, close } = await decided();
      expect(codeOf(await close({ withoutRefund }))).toBe("VALIDATION");
      expect(payments.reads).toEqual([]);
      expect((await h.load()).status.value).toBe("refund_requested");
    });
  });

  it("a return closed without a refund can never be paid by Finish afterwards", async () => {
    const { payments, close, finish } = await decided();
    await close({ withoutRefund: CASH });
    const result = await finish();
    expect(result.ok ? result.value.state : result.error.code).toBe("BUSINESS_RULE");
    expect(payments.requests).toEqual([]);
  });

  it.each(["replacement", "repair"] as const)(
    "a %s closes without Payments being asked, whatever is claimed",
    async (outcome) => {
      const { h, payments, close } = await decided(outcome);
      payments.refunds = new Error("must not be asked");
      expect(codeOf(await close({ withoutRefund: CASH }))).toBe("closed");
      expect(payments.reads).toEqual([]);
      expect((await h.load()).storedDecision["closedWithoutRefund"]).toBeUndefined();
    },
  );

  it("a return that is already closed is refused as before", async () => {
    const { payments, close } = await decided();
    payments.refunds = COMPLETED;
    await close();
    expect(codeOf(await close())).toBe("BUSINESS_RULE");
    expect(payments.reads).toHaveLength(1);
  });

  it.each([
    ["an unknown return", { returnId: "00000000-0000-4000-8000-0000000000ff" }],
    ["another tenant's return", { tenantId: "tenant-b" }],
  ])("%s is not found", async (_name, input) => {
    const { payments, close } = await decided();
    expect(codeOf(await close(input))).toBe("NOT_FOUND");
    expect(payments.reads).toEqual([]);
  });
});
