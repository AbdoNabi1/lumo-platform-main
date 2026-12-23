import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { RefundRefusedError } from "@platform/contracts";
import { logger } from "@platform/utils";
import { RefundPaymentLifecycle } from "./application/payment-lifecycle.use-cases";
import { PaymentProviderUnavailableError } from "./application/ports";
import {
  Crash,
  harness,
  MINUTE,
  ReadingRefundProvider,
  seedCaptured,
  T0,
  usd,
  type CrashPoint,
} from "./test-support/refund-harness";
import { staticProviders } from "./test-support/static-provider-resolver";

/**
 * Wave 3b-2a (T2b): the process dies after each step, then a new one repeats the same key (or asks for
 * another refund). `calls` is the measured number of provider refund calls over both processes.
 * `CRASH_TABLE=1` prints what was measured.
 */

interface Scenario {
  readonly crash?: CrashPoint;
  /** What the provider does on the first (dying) process's call. */
  readonly provider?: "completes" | "refuses" | "throws";
  /** The first process cannot resolve the provider (T-release). */
  readonly unresolvable?: boolean;
  /** Another refund is claimed between this reservation and its claim (claim release). */
  readonly blocked?: boolean;
}

interface Row {
  readonly status: string;
  readonly sent: boolean;
}

const measured: Record<string, unknown>[] = [];
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  if (process.env["CRASH_TABLE"] !== undefined)
    process.stdout.write(`${JSON.stringify(measured)}
`);
});

async function die(scenario: Scenario) {
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  const provider = new ReadingRefundProvider();
  const h = harness({ provider });
  seedCaptured(h.store);
  h.uow.crash = scenario.crash;
  let dying = true;
  provider.onRefund = () => {
    if (!dying) return;
    if (scenario.provider === "refuses") throw new RefundRefusedError("declined");
    if (scenario.provider === "throws") throw new Error("connection reset");
  };
  const working = staticProviders(provider);
  const first = new RefundPaymentLifecycle({
    ...h.deps,
    providers: {
      ...working,
      resolveForExisting: async () => {
        if (scenario.blocked === true) {
          const intent = await h.stored();
          intent.requestRefund(usd(100), "other", T0, "k-other");
          intent.markSent("other", T0);
          await h.store.save(intent, "tenant-a");
        }
        if (scenario.unresolvable === true) {
          throw new PaymentProviderUnavailableError("stripe", "no credentials");
        }
        return provider;
      },
    },
  });
  const request = {
    tenantId: "tenant-a",
    paymentIntentId: "pi-1",
    amountMinor: 400,
    currency: "USD",
    idempotencyKey: "k-1",
  };
  const died = await first.execute(request).then(
    () => false,
    (error: unknown) => {
      if (!(error instanceof Crash)) throw error;
      return true;
    },
  );
  dying = false;
  h.uow.crash = undefined;
  const mine = async () => (await h.rows()).find((r) => r.idempotencyKey === "k-1");
  const before = await mine();
  const stored: Row | null =
    before === undefined ? null : { status: before.status, sent: before.sentAt !== undefined };

  const restarted = new RefundPaymentLifecycle(h.deps);
  const next = async (key = "k-1", amountMinor = 400) => {
    const result = await restarted.execute({ ...request, idempotencyKey: key, amountMinor });
    return result.ok ? result.value.state : result.error.code;
  };
  return { h, provider, died, stored, refundId: before?.id.toString(), mine, next };
}

const CASES: readonly [
  name: string,
  scenario: Scenario,
  dies: boolean,
  stored: Row | null,
  sameKey: string,
  otherKey: string,
  calls: number,
][] = [
  [
    "C0 inside the reservation transaction",
    { crash: { run: 1, when: "before-commit" } },
    true,
    null,
    "completed",
    "completed",
    1,
  ],
  [
    "C1 after the reservation commit",
    { crash: { run: 1, when: "after-commit" } },
    true,
    { status: "pending", sent: false },
    "completed",
    "completed",
    1,
  ],
  [
    "C2 inside the claim transaction",
    { crash: { run: 2, when: "before-commit" } },
    true,
    { status: "pending", sent: false },
    "completed",
    "completed",
    1,
  ],
  [
    "C3 after the claim commit, before the call",
    { crash: { run: 2, when: "after-commit" } },
    true,
    { status: "pending", sent: true },
    "unconfirmed",
    "REFUND_UNCONFIRMED",
    0,
  ],
  [
    "C4 during the call (no answer read)",
    { provider: "throws" },
    false,
    { status: "pending", sent: true },
    "unconfirmed",
    "REFUND_UNCONFIRMED",
    1,
  ],
  [
    "C5 provider completed, before the settle commit",
    { crash: { run: 3, when: "before-commit" } },
    true,
    { status: "pending", sent: true },
    "unconfirmed",
    "REFUND_UNCONFIRMED",
    1,
  ],
  [
    "C6 after the settle commit, before the reply",
    { crash: { run: 3, when: "after-commit" } },
    true,
    { status: "completed", sent: true },
    "completed",
    "completed",
    1,
  ],
  [
    "C7 refused, after the settle commit",
    { provider: "refuses", crash: { run: 3, when: "after-commit" } },
    true,
    { status: "failed", sent: true },
    "REFUND_REFUSED",
    "completed",
    1,
  ],
  [
    "T-release commit",
    { unresolvable: true, crash: { run: 2, when: "after-commit" } },
    true,
    { status: "failed", sent: false },
    "REFUND_REFUSED",
    "completed",
    0,
  ],
  [
    "claim-release commit",
    // The other sender writes straight to the store, so this claim is still transaction 2.
    { blocked: true, crash: { run: 2, when: "after-commit" } },
    true,
    { status: "failed", sent: false },
    "REFUND_REFUSED",
    "REFUND_UNCONFIRMED",
    0,
  ],
];

describe("the process dies after step N", () => {
  it.each(CASES)(
    "%s: the same key again",
    async (name, scenario, dies, stored, sameKey, _o, calls) => {
      const run = await die(scenario);
      expect(run.died).toBe(dies);
      expect(run.stored).toEqual(stored);

      const answer = await run.next();

      measured.push({
        case: name,
        stored: run.stored,
        sameKey: answer,
        calls: run.provider.calls.length,
      });
      expect(answer).toBe(sameKey);
      // A call that repeats the key sends at most what was never sent.
      expect(run.provider.calls).toHaveLength(calls);
      // Same logical refund throughout: the same row, never a second one.
      const after = await run.mine();
      if (run.refundId !== undefined) expect(after?.id.toString()).toBe(run.refundId);
    },
  );

  it.each(CASES)("%s: another key", async (name, scenario, _d, _s, _sameKey, otherKey) => {
    const run = await die(scenario);
    const before = run.provider.calls.length;

    const answer = await run.next("k-2", 100);

    measured.push({ case: name, otherKey: answer });
    expect(answer).toBe(otherKey);
    expect(run.provider.calls.length - before).toBe(answer === "completed" ? 1 : 0);
  });

  it("C8 the claim time is what a new process reads back", async () => {
    const run = await die({ crash: { run: 2, when: "after-commit" } });
    expect((await run.mine())?.sentAt).toEqual(T0);
  });

  it("a Stripe-like provider finishes C5: it finds the refund and sends nothing", async () => {
    const run = await die({ crash: { run: 3, when: "before-commit" } });
    run.provider.answer = "completed";
    expect(await run.next()).toBe("completed");
    expect(run.provider.calls).toHaveLength(1);
  });

  it("a Stripe-like provider frees C3 once it says the refund was never made", async () => {
    const run = await die({ crash: { run: 2, when: "after-commit" } });
    expect(await run.next()).toBe("unconfirmed");
    run.h.clock.advance(10 * MINUTE);
    run.provider.answer = "refused";
    expect(await run.next()).toBe("REFUND_REFUSED");
    expect((await run.h.stored()).refundableMinor).toBe(1000);
    expect(run.provider.calls).toHaveLength(0);
  });
});
