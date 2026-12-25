import { beforeEach, describe, expect, it } from "vitest";
import { ReturnRefusalError } from "../domain/errors";
import { acceptAll } from "../testing/accepted-return-fixture";
import {
  HARNESS_LINE_A,
  HARNESS_LINE_B,
  HARNESS_ORDER,
  HARNESS_RETURN,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import { ScriptedPaymentsPort } from "../testing/scripted-payments-port";
import type { RefundRequestResult, RefundVerificationPort } from "./ports";
import { DecideResolution, type DecideResolutionInput } from "./return-lifecycle.use-cases";

/** A return at `items_accepted` and the resolution use case over a scripted Payments port. */
async function accepted(verify?: RefundVerificationPort["isRefundable"]) {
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
  await h.repository.save(rr, HARNESS_TENANT);
  h.notified.length = 0;
  const payments = new ScriptedPaymentsPort();
  const useCase = new DecideResolution({
    ...h.deps,
    paymentsPort: payments,
    ...(verify === undefined ? {} : { refundVerification: { isRefundable: verify } }),
  });
  const resolve = (input: Partial<DecideResolutionInput> = {}) =>
    useCase.execute({
      tenantId: HARNESS_TENANT,
      returnId: HARNESS_RETURN,
      outcome: "refund",
      amountMinor: 400,
      currency: "EGP",
      ...input,
    });
  return { h, payments, resolve };
}

const codeOf = (result: Awaited<ReturnType<DecideResolution["execute"]>>) => {
  if (result.ok) return "ok";
  return result.error instanceof ReturnRefusalError ? result.error.refusalCode : result.error.code;
};

describe("DecideResolution - what Payments answered about the refund", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("a paid refund answers the status and nothing else, under the return's first key", async () => {
    const { payments, resolve } = await accepted();
    expect(await resolve()).toEqual({
      ok: true,
      value: { returnId: HARNESS_RETURN, status: "refund_requested" },
    });
    expect(payments.requests).toEqual([
      {
        orderRef: HARNESS_ORDER,
        amountMinor: 400,
        currency: "EGP",
        idempotencyKey: `${HARNESS_RETURN}:refund`,
        tenantId: HARNESS_TENANT,
      },
    ]);
  });

  it.each<[RefundRequestResult, string]>([
    [{ state: "unconfirmed", refundId: "refund-1" }, "REFUND_UNCONFIRMED"],
    [{ state: "blocked" }, "REFUND_UNCONFIRMED"],
    [{ state: "refused" }, "REFUND_REFUSED"],
    [{ state: "not_possible" }, "RETURN_REFUND_NOT_POSSIBLE"],
  ])("%j is refused by name, and the decision stays and is announced", async (answer, code) => {
    const { h, payments, resolve } = await accepted();
    payments.answer = answer;
    const result = await resolve();
    expect(codeOf(result)).toBe(code);
    if (!result.ok) expect((result.error as ReturnRefusalError).httpStatus).toBe(409);
    const stored = await h.load();
    expect(stored.status.value).toBe("refund_requested");
    expect(stored.refundDecision?.amountMinor).toBe(400);
    expect(h.notified).toEqual(["refund_requested"]);
  });

  it("an unconfirmed refund on the order stops the decision before anything is decided", async () => {
    let ceilingAsked = 0;
    const { h, payments, resolve } = await accepted(() => {
      ceilingAsked += 1;
      return Promise.resolve(false);
    });
    payments.refunds = { orderHasUnconfirmed: true };
    const before = (await h.load()).version;
    expect(codeOf(await resolve())).toBe("RETURN_REFUND_BLOCKED");
    const stored = await h.load();
    expect(stored.status.value).toBe("items_accepted");
    expect(stored.refundDecision).toBeUndefined();
    expect(stored.version).toBe(before);
    expect(payments.requests).toEqual([]);
    expect(ceilingAsked).toBe(0);
    expect(h.notified).toEqual([]);
    expect(payments.reads).toEqual([
      { orderRef: HARNESS_ORDER, returnIds: [HARNESS_RETURN], tenantId: HARNESS_TENANT },
    ]);
  });

  it("a return already decided is refused by its status, never as if nothing had been decided", async () => {
    const { payments, resolve } = await accepted();
    await resolve();
    payments.refunds = { settlement: "unconfirmed", orderHasUnconfirmed: true };
    expect(codeOf(await resolve())).toBe("BUSINESS_RULE");
    expect(payments.requests).toHaveLength(1);
  });

  it("a failed read of Payments decides nothing", async () => {
    const { h, payments, resolve } = await accepted();
    payments.refunds = new Error("payments are down");
    await expect(resolve()).rejects.toThrow("payments are down");
    expect((await h.load()).status.value).toBe("items_accepted");
    expect(payments.requests).toEqual([]);
  });

  it.each(["replacement", "repair"] as const)(
    "a %s never asks Payments anything",
    async (outcome) => {
      const { payments, resolve } = await accepted();
      payments.refunds = { orderHasUnconfirmed: true };
      const result = await resolve({ outcome, amountMinor: undefined, currency: undefined });
      expect(result).toMatchObject({ ok: true, value: { status: `${outcome}_requested` } });
      expect(payments.reads).toEqual([]);
      expect(payments.requests).toEqual([]);
    },
  );

  it("an unknown return is 404 before Payments is asked", async () => {
    const { payments, resolve } = await accepted();
    const missing = "00000000-0000-4000-8000-0000000000ff";
    expect(codeOf(await resolve({ returnId: missing }))).toBe("NOT_FOUND");
    expect(payments.reads).toEqual([]);
  });
});
