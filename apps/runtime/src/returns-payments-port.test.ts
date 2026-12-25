import type { Database } from "@platform/db";
import type { PaymentController } from "@platform/payments";
import { NO_RETURN_REFUNDS, type ReturnRefundAttempts } from "@platform/returns";
import { describe, expect, it } from "vitest";
import { PrismaPaymentsPortAdapter } from "./composition";

/** How Returns finds, continues and reads its own refunds in Payments (M9, M10, N15). */

const TENANT = "tenant-local";
const ORDER = "order-1";
const RETURN = "0000000a-0000-4000-8000-0000000000aa";
const OTHER = "0000000b-0000-4000-8000-0000000000bb";
const KEY = `${RETURN}:refund`;
const NOW = new Date("2026-12-24T08:00:00.000Z");
const at = (secondsAgo: number) => new Date(NOW.getTime() - secondsAgo * 1000);

interface FakeRefund {
  readonly id: string;
  readonly amountMinor: number;
  readonly status: string;
  readonly idempotencyKey: string | null;
  readonly occurredAt: Date;
  readonly sentAt: Date | null;
  readonly failureReason: string | null;
}
interface FakeIntent {
  readonly id: string;
  readonly orderRef: string;
  readonly tenantId: string;
  readonly currency: string;
  readonly charges: readonly { readonly amountMinor: number }[];
  readonly refunds: readonly FakeRefund[];
}

/** A paid refund of 400 unless said otherwise. */
const refund = (id: string, key: string | null, over: Partial<FakeRefund> = {}): FakeRefund => ({
  id,
  amountMinor: 400,
  status: "completed",
  idempotencyKey: key,
  occurredAt: at(3600),
  sentAt: at(3600),
  failureReason: null,
  ...over,
});
const FAILED = { status: "failed", failureReason: "card closed" } as const;
const SENT = { status: "pending" } as const;
const unsent = (secondsAgo: number) =>
  ({ status: "pending", sentAt: null, occurredAt: at(secondsAgo) }) as const;

const intent = (
  id: string,
  captured: number,
  refunds: readonly FakeRefund[],
  over: Partial<FakeIntent> = {},
): FakeIntent => ({
  id,
  orderRef: ORDER,
  tenantId: TENANT,
  currency: "USD",
  charges: [{ amountMinor: captured }],
  refunds,
  ...over,
});

function adapterOver(
  rows: readonly FakeIntent[],
  answer: { status: number; body: unknown } = { status: 200, body: { state: "completed" } },
) {
  const calls: unknown[] = [];
  let reads = 0;
  const client = {
    $executeRaw: () => Promise.resolve(0),
    paymentIntent: {
      findMany: ({
        where,
      }: {
        where: { orderRef: string; tenantId: string; currency?: string };
      }) => {
        reads += 1;
        return Promise.resolve(
          rows.filter(
            (row) =>
              row.orderRef === where.orderRef &&
              row.tenantId === where.tenantId &&
              (where.currency === undefined || row.currency === where.currency),
          ),
        );
      },
    },
  };
  const prisma = {
    ...client,
    $transaction: (work: (tx: unknown) => Promise<unknown>) => work(client),
  } as unknown as Database;
  const payments = {
    refundLifecycle: (input: unknown) => {
      calls.push(input);
      return Promise.resolve(answer);
    },
  } as unknown as PaymentController;
  const adapter = new PrismaPaymentsPortAdapter(prisma, payments, { now: () => NOW });
  return {
    calls,
    readCount: () => reads,
    request: (amountMinor = 400) => adapter.requestRefund(ORDER, amountMinor, "USD", KEY, TENANT),
    read: (ids: readonly string[] = [RETURN]) => adapter.readRefunds(ORDER, ids, TENANT),
  };
}

describe("PrismaPaymentsPortAdapter.requestRefund", () => {
  it.each([
    ["REFUND_REFUSED", "refused"],
    ["REFUND_UNCONFIRMED", "blocked"],
  ])("a 409 %s is answered by name: %s", async (code, state) => {
    const h = adapterOver([intent("intent-1", 900, [])], { status: 409, body: { code } });
    expect(await h.request()).toEqual({ state });
    expect(h.calls).toHaveLength(1);
  });

  it.each([
    [201, { state: "completed" }],
    [202, {}],
    [500, { code: "REFUND_REFUSED" }],
  ])("an answer it does not know is an error, never a result: %i %j", async (status, body) => {
    const h = adapterOver([intent("intent-1", 900, [])], { status, body });
    await expect(h.request()).rejects.toThrow(/refund execution failed/);
  });

  it.each([
    ["sent and unconfirmed", SENT],
    ["never sent", unsent(5)],
    ["completed", {}],
  ])(
    "continues on the payment that holds its key, with nothing left there: %s",
    async (_n, over) => {
      const h = adapterOver([
        intent("intent-1", 900, []),
        intent("intent-2", 400, [refund("r1", KEY, over)]),
      ]);
      expect(await h.request()).toEqual({ state: "completed" });
      expect(h.calls).toEqual([
        {
          tenantId: TENANT,
          paymentIntentId: "intent-2",
          amountMinor: 400,
          currency: "USD",
          idempotencyKey: KEY,
        },
      ]);
    },
  );

  it("never adopts a refund of another amount", async () => {
    const h = adapterOver([
      intent("intent-1", 900, [refund("r1", KEY, { ...SENT, amountMinor: 300 })]),
    ]);
    expect(await h.request()).toEqual({ state: "not_possible" });
    expect(h.calls).toHaveLength(0);
  });

  it("is blocked, not impossible, when an unconfirmed refund holds what is missing", async () => {
    const h = adapterOver([intent("intent-1", 400, [refund("r1", "someone-else", SENT)])]);
    expect(await h.request()).toEqual({ state: "blocked" });
    expect(h.calls).toHaveLength(0);
  });
});

describe("PrismaPaymentsPortAdapter.readRefunds", () => {
  const EGP = { currency: "EGP" };

  it.each<[string, readonly FakeIntent[], Partial<ReturnRefundAttempts>]>([
    ["nothing", [intent("intent-1", 900, [])], {}],
    [
      "paid",
      [intent("intent-1", 900, [refund("r1", KEY)])],
      { settlement: "completed", paymentIntentId: "intent-1", refundId: "r1", attempts: 1 },
    ],
    [
      "paid on the second payment, in another currency",
      [intent("intent-1", 900, []), intent("intent-2", 900, [refund("r1", KEY)], EGP)],
      { settlement: "completed", paymentIntentId: "intent-2", refundId: "r1", attempts: 1 },
    ],
    [
      "refused, then paid under the next key",
      [intent("intent-1", 900, [refund("r1", KEY, FAILED), refund("r2", `${KEY}:1`)])],
      { settlement: "completed", paymentIntentId: "intent-1", refundId: "r2", attempts: 2 },
    ],
    [
      "refused, then sent and unconfirmed",
      [intent("intent-1", 900, [refund("r1", KEY, FAILED), refund("r2", `${KEY}:1`, SENT)])],
      {
        settlement: "unconfirmed",
        paymentIntentId: "intent-1",
        refundId: "r2",
        openKey: `${KEY}:1`,
        attempts: 2,
        orderHasUnconfirmed: true,
      },
    ],
    [
      "never sent, 59 s old",
      [intent("intent-1", 900, [refund("r1", KEY, unsent(59))])],
      {
        paymentIntentId: "intent-1",
        refundId: "r1",
        openKey: KEY,
        openMayStillBeSent: true,
        attempts: 1,
      },
    ],
    [
      "never sent, 60 s old",
      [intent("intent-1", 900, [refund("r1", KEY, unsent(60))])],
      { paymentIntentId: "intent-1", refundId: "r1", openKey: KEY, attempts: 1 },
    ],
    [
      "refused twice, on two payments: the latest is named",
      [
        intent("intent-1", 900, [refund("r1", KEY, FAILED)]),
        intent("intent-2", 900, [refund("r2", `${KEY}:1`, { ...FAILED, occurredAt: at(60) })]),
      ],
      { settlement: "refused", paymentIntentId: "intent-2", refundId: "r2", attempts: 2 },
    ],
    [
      "failed with no reason recorded",
      [intent("intent-1", 900, [refund("r1", KEY, { status: "failed" })])],
      {
        settlement: "refused",
        paymentIntentId: "intent-1",
        refundId: "r1",
        attempts: 1,
        unproven: true,
      },
    ],
    [
      "paid refunds of the order itself, of another return, and without a key",
      [
        intent("intent-1", 900, [
          refund("r1", "order:order-refund:1"),
          refund("r2", `${OTHER}:refund`),
          refund("r3", null),
        ]),
      ],
      {},
    ],
    [
      "an unconfirmed refund that is not this return's",
      [intent("intent-1", 900, [refund("r1", `${OTHER}:refund`, SENT)])],
      { orderHasUnconfirmed: true },
    ],
    [
      "keys that only look like this return's",
      [
        intent("intent-1", 900, [
          refund("r1", `${KEY}:0`),
          refund("r2", `${KEY}:x`),
          refund("r3", `x${KEY}`),
          refund("r4", `${KEY}:1:2`),
        ]),
      ],
      {},
    ],
  ])("%s", async (_name, rows, expected) => {
    const h = adapterOver(rows);
    expect((await h.read()).get(RETURN)).toEqual({ ...NO_RETURN_REFUNDS, ...expected });
    expect(h.calls).toHaveLength(0);
  });

  it("answers several returns from one read, each with its own refunds, whatever the case of the id", async () => {
    const h = adapterOver([
      intent("intent-1", 900, [
        refund("r1", `${RETURN.toUpperCase()}:refund`),
        refund("r2", `${OTHER}:refund`, FAILED),
      ]),
    ]);
    const result = await h.read([RETURN, OTHER]);
    expect(result.get(RETURN)?.settlement).toBe("completed");
    expect(result.get(OTHER)?.settlement).toBe("refused");
    expect(h.readCount()).toBe(1);
  });

  it.each([{ tenantId: "other-tenant" }, { orderRef: "order-2" }])(
    "sees nothing of a payment under %j",
    async (over) => {
      const h = adapterOver([intent("intent-1", 900, [refund("r1", KEY, SENT)], over)]);
      expect((await h.read()).get(RETURN)).toEqual(NO_RETURN_REFUNDS);
    },
  );
});
