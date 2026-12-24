import { ConcurrencyError } from "@platform/utils";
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
import { FinishReturnRefund, type FinishReturnRefundInput } from "./finish-return-refund.use-case";
import type { RefundRequestResult, ReturnRefundAttempts, TenantScopedUnitOfWork } from "./ports";

const KEY = `${HARNESS_RETURN}:refund`;
const CONFIRMED = { note: "  checked the dashboard, not paid  " };

/** `priced`: a replacement stored with an amount, which the resolution route lets through. */
type Outcome = "refund" | "replacement" | "repair" | "priced" | "undecided";

/** A return whose resolution is decided (400 EGP for a refund), and Finish over a scripted Payments port. */
async function decided(outcome: Outcome = "refund") {
  let open = 0;
  const unitOfWork: TenantScopedUnitOfWork = {
    run: async (_tenantId, work) => {
      open += 1;
      try {
        return await work(undefined);
      } finally {
        open -= 1;
      }
    },
  };
  const h = lifecycleHarness({ unitOfWork });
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
  if (outcome !== "undecided") {
    const decision =
      outcome === "refund"
        ? RefundDecision.create("refund", 400, "EGP")
        : outcome === "priced"
          ? RefundDecision.create("replacement", 400, "EGP")
          : RefundDecision.create(outcome);
    if (!decision.ok) throw new Error("fixture");
    rr.decideResolution(decision.value, h.ids.generate(), h.clock.now());
  }
  await h.repository.save(rr, HARNESS_TENANT);
  h.notified.length = 0;
  const payments = new ScriptedPaymentsPort();
  const useCase = new FinishReturnRefund({ ...h.deps, paymentsPort: payments });
  const finish = (input: Partial<FinishReturnRefundInput> = {}) =>
    useCase.execute({
      tenantId: HARNESS_TENANT,
      returnId: HARNESS_RETURN,
      actorId: HARNESS_STAFF,
      ...input,
    });
  const close = async () => {
    const stored = await h.load();
    stored.close(h.ids.generate(), h.clock.now());
    await h.repository.save(stored, HARNESS_TENANT);
  };
  return { h, payments, finish, close, openTransactions: () => open };
}

const codeOf = (result: Awaited<ReturnType<FinishReturnRefund["execute"]>>) => {
  if (result.ok) return result.value.state;
  return result.error instanceof ReturnRefusalError ? result.error.refusalCode : result.error.code;
};
const keysOf = (payments: ScriptedPaymentsPort) => payments.requests.map((r) => r.idempotencyKey);

describe("FinishReturnRefund", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("sends the stored decision's amount under the first key, with no transaction open", async () => {
    const { h, payments, finish, openTransactions } = await decided();
    let openAtCall = -1;
    let storedAtCall: unknown;
    payments.onRequest = async () => {
      openAtCall = openTransactions();
      storedAtCall = (await h.load()).storedDecision["refundFinish"];
    };
    expect(await finish()).toEqual({
      ok: true,
      value: { returnId: HARNESS_RETURN, state: "completed", amountMinor: 400, currency: "EGP" },
    });
    expect(payments.requests).toEqual([
      {
        orderRef: HARNESS_ORDER,
        amountMinor: 400,
        currency: "EGP",
        idempotencyKey: KEY,
        tenantId: HARNESS_TENANT,
      },
    ]);
    expect(openAtCall).toBe(0);
    // recorded before the money: a close at the same moment can see that someone is sending
    expect(storedAtCall).toEqual({
      actorId: HARNESS_STAFF,
      at: expect.any(String) as string,
      attempt: 0,
    });
    expect((await h.load()).status.value).toBe("refund_requested");
  });

  it.each<[string, Partial<ReturnRefundAttempts>, string]>([
    ["never sent", { openKey: KEY, attempts: 1 }, KEY],
    ["sent", { settlement: "unconfirmed", openKey: KEY, attempts: 1 }, KEY],
    [
      "sent, after a refused one",
      { settlement: "unconfirmed", openKey: `${KEY}:1`, attempts: 2 },
      `${KEY}:1`,
    ],
    ["refused once", { settlement: "refused", attempts: 1 }, `${KEY}:1`],
    ["refused twice", { settlement: "refused", attempts: 2 }, `${KEY}:2`],
  ])("uses the right key when the refund was %s", async (_name, refunds, key) => {
    const { h, payments, finish } = await decided();
    payments.refunds = refunds;
    expect(codeOf(await finish())).toBe("completed");
    expect(keysOf(payments)).toEqual([key]);
    expect((await h.load()).storedDecision["refundFinish"]).toMatchObject({
      attempt: Number(key.split(":refund:")[1] ?? 0),
    });
  });

  it("answers a paid refund as done, sends nothing and stores nothing, even on a closed return", async () => {
    const { h, payments, finish, close } = await decided();
    payments.refunds = { settlement: "completed", attempts: 1 };
    const version = (await h.load()).version;
    expect(codeOf(await finish())).toBe("completed");
    expect((await h.load()).version).toBe(version);
    await close();
    expect(codeOf(await finish())).toBe("completed");
    expect(payments.requests).toEqual([]);
  });

  it("says a refund is not confirmed, by its id, and never calls it done", async () => {
    const { payments, finish } = await decided();
    payments.answer = { state: "unconfirmed", refundId: "refund-1" };
    expect(await finish()).toEqual({
      ok: true,
      value: {
        returnId: HARNESS_RETURN,
        state: "unconfirmed",
        refundId: "refund-1",
        amountMinor: 400,
        currency: "EGP",
      },
    });
  });

  it.each<[RefundRequestResult["state"], string]>([
    ["refused", "REFUND_REFUSED"],
    ["blocked", "REFUND_UNCONFIRMED"],
    ["not_possible", "RETURN_REFUND_NOT_POSSIBLE"],
  ])("%s is refused as %s", async (state, code) => {
    const { payments, finish } = await decided();
    payments.answer = { state } as RefundRequestResult;
    expect(codeOf(await finish())).toBe(code);
    expect(payments.requests).toHaveLength(1);
  });

  describe("an old failure that does not prove nothing was paid", () => {
    const UNPROVEN = { settlement: "refused", attempts: 1, unproven: true } as const;

    it("sends nothing until staff say it was not paid", async () => {
      const { h, payments, finish } = await decided();
      payments.refunds = UNPROVEN;
      const version = (await h.load()).version;
      expect(codeOf(await finish())).toBe("RETURN_REFUND_UNPROVEN");
      expect(payments.requests).toEqual([]);
      expect((await h.load()).version).toBe(version);
    });

    it("sends under the next key once they do, and keeps who said it, when and why", async () => {
      const { h, payments, finish } = await decided();
      payments.refunds = UNPROVEN;
      expect(codeOf(await finish({ previousNotPaid: CONFIRMED }))).toBe("completed");
      expect(keysOf(payments)).toEqual([`${KEY}:1`]);
      const said = {
        actorId: HARNESS_STAFF,
        at: expect.any(String) as string,
        note: "checked the dashboard, not paid",
      };
      expect((await h.load()).storedDecision["refundNotPaid"]).toEqual([said]);

      // a later press never erases what was said before
      await finish();
      await finish({ previousNotPaid: { note: "again" }, actorId: "staff-2" });
      expect((await h.load()).storedDecision["refundNotPaid"]).toEqual([
        said,
        { ...said, actorId: "staff-2", note: "again" },
      ]);
    });

    it("asks nothing when an attempt is already open: that one is continued", async () => {
      const { h, payments, finish } = await decided();
      payments.refunds = { ...UNPROVEN, openKey: `${KEY}:1`, attempts: 2 };
      expect(codeOf(await finish())).toBe("completed");
      expect(keysOf(payments)).toEqual([`${KEY}:1`]);
      expect((await h.load()).storedDecision["refundNotPaid"]).toBeUndefined();
    });

    it("keeps no confirmation nobody needed", async () => {
      const { h, payments, finish } = await decided();
      payments.refunds = { settlement: "refused", attempts: 1 };
      await finish({ previousNotPaid: CONFIRMED });
      expect((await h.load()).storedDecision["refundNotPaid"]).toBeUndefined();
    });

    it.each(["", "   ", "x".repeat(501)])("refuses the note %j", async (note) => {
      const { payments, finish } = await decided();
      payments.refunds = UNPROVEN;
      expect(codeOf(await finish({ previousNotPaid: { note } }))).toBe("VALIDATION");
      expect(payments.requests).toEqual([]);
    });
  });

  it.each<Outcome>(["replacement", "repair", "priced", "undecided"])(
    "refuses a return with no refund decision (%s) without asking Payments",
    async (outcome) => {
      const { payments, finish } = await decided(outcome);
      expect(codeOf(await finish())).toBe("RETURN_REFUND_NOT_DECIDED");
      expect(payments.reads).toEqual([]);
      expect(payments.requests).toEqual([]);
    },
  );

  it("refuses a closed return whose money was never paid", async () => {
    const { payments, finish, close } = await decided();
    await close();
    expect(codeOf(await finish())).toBe("BUSINESS_RULE");
    expect(payments.requests).toEqual([]);
  });

  it("refuses when the return is closed while Payments is being read", async () => {
    const { payments, finish, close } = await decided();
    const read = payments.readRefunds.bind(payments);
    payments.readRefunds = async (...args) => {
      const refunds = await read(...args);
      await close();
      return refunds;
    };
    expect(codeOf(await finish())).toBe("BUSINESS_RULE");
    expect(payments.requests).toEqual([]);
  });

  it("records again after losing the version race, and sends once", async () => {
    const { h, payments, finish } = await decided();
    const save = h.repository.save.bind(h.repository);
    let lost = 0;
    h.repository.save = (...args) => {
      lost += 1;
      return lost === 1 ? Promise.reject(new ConcurrencyError("lost the race")) : save(...args);
    };
    expect(codeOf(await finish())).toBe("completed");
    expect(lost).toBe(2);
    expect(payments.requests).toHaveLength(1);
  });

  it("sends nothing when Payments cannot be read", async () => {
    const { payments, finish } = await decided();
    payments.refunds = new Error("payments are down");
    await expect(finish()).rejects.toThrow("payments are down");
    expect(payments.requests).toEqual([]);
  });

  it.each([
    ["an unknown return", { returnId: "00000000-0000-4000-8000-0000000000ff" }],
    ["another tenant's return", { tenantId: "tenant-b" }],
  ])("%s is not found", async (_name, input) => {
    const { payments, finish } = await decided();
    expect(codeOf(await finish(input))).toBe("NOT_FOUND");
    expect(payments.reads).toEqual([]);
  });

  it.each(["", "  "])("needs the person who asked (%j)", async (actorId) => {
    const { payments, finish } = await decided();
    expect(codeOf(await finish({ actorId }))).toBe("VALIDATION");
    expect(payments.reads).toEqual([]);
    expect(payments.requests).toEqual([]);
  });
});
