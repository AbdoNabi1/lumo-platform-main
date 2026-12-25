import type { PaymentProvider, ProviderIntent, RefundOutcome } from "@platform/contracts";
import { RefundRefusedError } from "@platform/contracts";
import type { Database } from "@platform/db";
import { JsonEventSerializer } from "@platform/domain-events";
import { wirePayments, type PaymentIntent } from "@platform/payments";
import { wireReturns } from "@platform/returns";
import { seedAcceptedReturn } from "@platform/returns/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { PrismaPaymentsPortAdapter } from "./composition";

/**
 * A return's refund over the REAL Returns and Payments use cases and the real adapter between them: how many times the
 * provider is asked to pay. In memory: only the adapter's read is faked, from the very payments the use cases write.
 */

const TENANT = "tenant-a";
const ORDER = "0000000d-0000-4000-8000-0000000000dd";
const RETURN = "0000000a-0000-4000-8000-0000000000aa";
const LINE = "0000000e-0000-4000-8000-0000000000ee";
const STAFF = "staff-admin";
const KEY = `${RETURN}:refund`;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const timeout = () => {
  throw new Error("timed out");
};
const refuse = () => {
  throw new RefundRefusedError("card closed");
};

class Provider implements PaymentProvider {
  readonly sent: number[] = [];
  outcome: RefundOutcome = "unknown";
  onRefund: () => Promise<void> | void = () => undefined;

  createIntent(): Promise<ProviderIntent> {
    return Promise.resolve({ providerIntentId: "pi_1", clientHandle: "cs_1" });
  }
  capture(): Promise<void> {
    return Promise.resolve();
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
  verifyWebhook(): Promise<boolean> {
    return Promise.resolve(true);
  }
  async refund(_reference: string, amountMinor: number): Promise<void> {
    this.sent.push(amountMinor);
    await this.onRefund();
  }
  readRefundOutcome(): Promise<RefundOutcome> {
    return Promise.resolve(this.outcome);
  }
}

/** Payments of the order (one per amount captured), and a return whose items are accepted. */
async function shop(captured: readonly number[] = [400]) {
  let ms = Date.parse("2026-12-24T08:00:00.000Z");
  const clock = { now: () => new Date(ms) };
  let ids = 0;
  const idGenerator = {
    generate: () => `00000000-0000-7000-8000-${(ids += 1).toString(16).padStart(12, "0")}`,
  };
  const base = { serializer: new JsonEventSerializer(), idGenerator, clock };
  const provider = new Provider();
  const { payments } = wirePayments({ ...base, paymentProvider: provider });
  const ok = (answer: { readonly status: number; readonly body: unknown }) => {
    if (answer.status >= 300) throw new Error(`fixture: ${JSON.stringify(answer)}`);
    return answer.body;
  };
  ok(
    await payments.updateMerchantPaymentSettings({ tenantId: TENANT, enabledMethods: ["stripe"] }),
  );

  const intentIds: string[] = [];
  for (const amountMinor of captured) {
    const opened = await payments.createIntentLifecycle({
      tenantId: TENANT,
      orderRef: ORDER,
      provider: "stripe",
      amountMinor,
      currency: "EGP",
      allowStaffRecorded: false,
    });
    const { paymentIntentId } = ok(opened) as { paymentIntentId: string };
    const at = { tenantId: TENANT, paymentIntentId };
    ok(await payments.advance({ ...at, toStatus: "processing" }));
    ok(
      await payments.authorize({
        ...at,
        pspReference: `psp-${intentIds.length}`,
        paymentMethodToken: "tok_visa",
        authorizedAmountMinor: amountMinor,
      }),
    );
    ok(await payments.captureLifecycle(at));
    intentIds.push(paymentIntentId);
  }

  const intentOf = async (index = 0): Promise<PaymentIntent> =>
    ok(
      await payments.getPaymentIntent({
        tenantId: TENANT,
        paymentIntentId: intentIds[index] ?? "",
      }),
    ) as PaymentIntent;
  const client = {
    $executeRaw: () => Promise.resolve(0),
    paymentIntent: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => {
        expect(where).toMatchObject({ orderRef: ORDER, tenantId: TENANT });
        const intents = await Promise.all(intentIds.map((_id, index) => intentOf(index)));
        return intents.map((intent) => ({
          id: intent.id.toString(),
          charges: intent.charges.map((charge) => ({ amountMinor: charge.amount.amountMinor })),
          refunds: intent.refunds.map((refund) => ({
            id: refund.id.toString(),
            amountMinor: refund.amount.amountMinor,
            status: refund.status,
            idempotencyKey: refund.idempotencyKey ?? null,
            occurredAt: refund.occurredAt,
            sentAt: refund.sentAt ?? null,
            failureReason: refund.failureReason ?? null,
          })),
        }));
      },
    },
  };
  const prisma = {
    ...client,
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(client),
  } as unknown as Database;
  const wired = wireReturns({
    ...base,
    paymentsPort: new PrismaPaymentsPortAdapter(prisma, payments, clock),
  });
  await seedAcceptedReturn(wired.repository, {
    tenantId: TENANT,
    returnId: RETURN,
    orderRef: ORDER,
    lines: [{ orderItemRef: LINE, productRef: "product-1", quantity: 1, disposition: "discard" }],
    ids: idGenerator,
    clock,
  });

  const target = { tenantId: TENANT, returnId: RETURN };
  return {
    provider,
    payments,
    intentOf,
    advance: (by: number) => {
      ms += by;
    },
    status: async () => (await wired.repository.findById(RETURN, TENANT))?.status.value,
    resolve: () =>
      wired.returns.resolution({ ...target, outcome: "refund", amountMinor: 400, currency: "EGP" }),
    finish: (note?: string) =>
      wired.returns.finishRefund({
        ...target,
        actorId: STAFF,
        ...(note === undefined ? {} : { previousNotPaid: { note } }),
      }),
    close: (note?: string) =>
      wired.returns.advance({
        ...target,
        toStatus: "closed",
        ...(note === undefined ? {} : { withoutRefund: { note, actorId: STAFF } }),
      }),
    /** `[key, status]` of every refund on a payment. */
    rows: async (index = 0) =>
      (await intentOf(index)).refunds.map((refund) => [refund.idempotencyKey, refund.status]),
  };
}

/** A process that dies after it reserved the refund and before it was claimed for sending. */
async function reservedOnly(s: Awaited<ReturnType<typeof shop>>, key: string, index = 0) {
  const intent = await s.intentOf(index);
  intent.requestRefund(
    intent.amount,
    `reserved-${key}`,
    new Date(Date.parse("2026-12-24T08:00:00.000Z")),
    key,
  );
}

describe("a return's refund, end to end", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("a paid refund is paid once, however often Finish is pressed", async () => {
    const s = await shop();
    expect((await s.resolve()).status).toBe(200);
    expect((await s.finish()).status).toBe(200);
    expect((await s.finish()).status).toBe(200);
    expect(s.provider.sent).toEqual([400]);
    expect(await s.rows()).toEqual([[KEY, "completed"]]);
  });

  it("an unanswered refund is never sent again, and Finish ends with what the provider says", async () => {
    const s = await shop();
    s.provider.onRefund = timeout;
    expect(await s.resolve()).toMatchObject({ status: 409, body: { code: "REFUND_UNCONFIRMED" } });
    expect(await s.status()).toBe("refund_requested");
    s.provider.onRefund = () => undefined;
    s.advance(20 * MINUTE);
    expect(await s.finish()).toMatchObject({ status: 202, body: { state: "unconfirmed" } });
    s.provider.outcome = "completed";
    expect(await s.finish()).toMatchObject({ status: 200, body: { state: "completed" } });
    expect(s.provider.sent).toEqual([400]);
  });

  it("a refusal found on Finish is answered, not sent again in the same press; the next press is a new attempt", async () => {
    const s = await shop();
    s.provider.onRefund = timeout;
    await s.resolve();
    s.provider.onRefund = () => undefined;
    s.provider.outcome = "refused";
    expect(await s.finish()).toMatchObject({ status: 409, body: { code: "REFUND_REFUSED" } });
    expect(s.provider.sent).toEqual([400]);
    expect((await s.finish()).status).toBe(200);
    expect(s.provider.sent).toEqual([400, 400]);
    expect(await s.rows()).toEqual([
      [KEY, "failed"],
      [`${KEY}:1`, "completed"],
    ]);
  });

  it("refused attempts are numbered on, and a paid later one ends it", async () => {
    const s = await shop();
    s.provider.onRefund = refuse;
    expect(await s.resolve()).toMatchObject({ status: 409, body: { code: "REFUND_REFUSED" } });
    expect(await s.finish()).toMatchObject({ status: 409, body: { code: "REFUND_REFUSED" } });
    s.provider.onRefund = () => undefined;
    expect((await s.finish()).status).toBe(200);
    expect((await s.finish()).status).toBe(200);
    expect(await s.rows()).toEqual([
      [KEY, "failed"],
      [`${KEY}:1`, "failed"],
      [`${KEY}:2`, "completed"],
    ]);
    expect(s.provider.sent).toHaveLength(3);
  });

  it("a refund that died before it was sent is sent once, though it holds all that is left", async () => {
    const s = await shop();
    s.provider.onRefund = refuse;
    await s.resolve();
    s.provider.onRefund = () => undefined;
    await reservedOnly(s, `${KEY}:1`);
    expect((await s.finish()).status).toBe(200);
    expect(s.provider.sent).toHaveLength(2);
    expect(await s.rows()).toEqual([
      [KEY, "failed"],
      [`${KEY}:1`, "completed"],
    ]);
  });

  it("two presses at once send once", async () => {
    const s = await shop();
    s.provider.onRefund = refuse;
    await s.resolve();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.provider.onRefund = () => held;
    const both = [s.finish(), s.finish()];
    // the one that does not send answers without waiting for the one that does
    const first = await Promise.race(both);
    expect(first).toMatchObject({ status: 202, body: { state: "unconfirmed" } });
    release();
    expect((await Promise.all(both)).map((answer) => answer.status).sort()).toEqual([200, 202]);
    expect(s.provider.sent).toHaveLength(2);
    expect((await s.finish()).status).toBe(200);
    expect(s.provider.sent).toHaveLength(2);
  });

  it("Finish during the first sending does not send a second time", async () => {
    const s = await shop();
    let during: number | undefined;
    s.provider.onRefund = async () => {
      during = (await s.finish()).status;
    };
    expect((await s.resolve()).status).toBe(200);
    expect(during).toBe(202);
    expect(s.provider.sent).toEqual([400]);
  });

  it("another unconfirmed refund stops the decision, and nothing is decided or sent", async () => {
    const s = await shop([1000]);
    s.provider.onRefund = timeout;
    await s.payments.refundLifecycle({
      tenantId: TENANT,
      paymentIntentId: (await s.intentOf()).id.toString(),
      amountMinor: 100,
      currency: "EGP",
      idempotencyKey: "someone-else",
    });
    s.provider.onRefund = () => undefined;
    expect(await s.resolve()).toMatchObject({
      status: 409,
      body: { code: "RETURN_REFUND_BLOCKED" },
    });
    expect(await s.status()).toBe("items_accepted");
    expect(s.provider.sent).toEqual([100]);
    s.provider.outcome = "completed";
    await s.payments.checkRefund({
      tenantId: TENANT,
      paymentIntentId: (await s.intentOf()).id.toString(),
      refundId: (await s.intentOf()).refunds[0]?.id.toString() ?? "",
    });
    expect((await s.resolve()).status).toBe(200);
    expect(s.provider.sent).toEqual([100, 400]);
  });

  it("finds its refund on the payment that holds it, not on the one with money left", async () => {
    const s = await shop([100, 400, 900]);
    s.provider.onRefund = timeout;
    await s.resolve();
    s.provider.onRefund = () => undefined;
    s.provider.outcome = "completed";
    expect((await s.finish()).status).toBe(200);
    expect(s.provider.sent).toEqual([400]);
    expect(await s.rows(1)).toEqual([[KEY, "completed"]]);
    expect(await s.rows(2)).toEqual([]);
  });

  it("nothing left on any payment is refused, and nothing is sent", async () => {
    const s = await shop([300]);
    expect(await s.resolve()).toMatchObject({
      status: 409,
      body: { code: "RETURN_REFUND_NOT_POSSIBLE" },
    });
    expect(await s.finish()).toMatchObject({
      status: 409,
      body: { code: "RETURN_REFUND_NOT_POSSIBLE" },
    });
    expect(s.provider.sent).toEqual([]);
  });

  it("closes only once the money is back, and never without it while nobody knows", async () => {
    const s = await shop();
    s.provider.onRefund = timeout;
    await s.resolve();
    s.advance(HOUR);
    expect(await s.close()).toMatchObject({
      status: 409,
      body: { code: "RETURN_REFUND_NOT_COMPLETED" },
    });
    expect(await s.close("cash given")).toMatchObject({
      status: 409,
      body: { code: "REFUND_UNCONFIRMED" },
    });
    s.provider.outcome = "completed";
    await s.finish();
    expect((await s.close()).status).toBe(200);
    expect(await s.status()).toBe("closed");
    expect(s.provider.sent).toEqual([400]);
  });

  it("a refund paid under a later key closes the return too", async () => {
    const s = await shop();
    s.provider.onRefund = refuse;
    await s.resolve();
    s.provider.onRefund = () => undefined;
    await s.finish();
    expect((await s.close()).status).toBe(200);
  });

  it("a return closed without a refund is never paid afterwards", async () => {
    const s = await shop();
    s.provider.onRefund = refuse;
    await s.resolve();
    s.provider.onRefund = () => undefined;
    expect((await s.close("cash given")).status).toBe(200);
    expect(await s.finish()).toMatchObject({ status: 409, body: { code: "BUSINESS_RULE" } });
    expect(s.provider.sent).toHaveLength(1);
  });

  it("a return is not closed without a refund while Finish is sending the next attempt", async () => {
    const s = await shop();
    s.provider.onRefund = refuse;
    await s.resolve();
    let during: unknown;
    s.provider.onRefund = async () => {
      during = await s.close("cash given");
    };
    expect((await s.finish()).status).toBe(200);
    expect(during).toMatchObject({ status: 409, body: { code: "REFUND_UNCONFIRMED" } });
    expect(await s.status()).toBe("refund_requested");
    expect((await s.close()).status).toBe(200);
  });
});
