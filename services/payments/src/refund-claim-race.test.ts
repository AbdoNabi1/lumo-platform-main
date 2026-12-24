import { describe, expect, it } from "vitest";
import { ConcurrencyError } from "@platform/utils";
import { RefundTransitioned } from "./domain/events/refund-transitioned.event";
import {
  barrier,
  FakeRefundProvider,
  harness,
  ReadingRefundProvider,
  seedCaptured,
  T0,
  usd,
} from "./test-support/refund-harness";
import { staticProviders } from "./test-support/static-provider-resolver";

/** Wave 3b-2a (T2b): two senders. Barriers put both inside the same window on the same row version. */

type Harness = ReturnType<typeof harness>;
type Answer = Awaited<ReturnType<Harness["refund"]>>;

const answer = (result: Answer) => (result.ok ? result.value.state : result.error.code);
/** The provider answers slowly, so the loser re-reads while the winner's refund is still open. */
const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

/**
 * Both callers resolve the provider (both reservations committed), then both read for their claim
 * before either saves.
 */
function lockstepClaims(): Harness {
  const provider = new FakeRefundProvider();
  provider.onRefund = slow;
  const resolved = barrier(2);
  let armed = false;

  const h: Harness = harness({
    provider,
    deps: {
      providers: {
        ...staticProviders(provider),
        resolveForExisting: async () => {
          await resolved();
          if (!armed) {
            armed = true;
            h.store.afterFind = barrier(2);
          }
          return provider;
        },
      },
    },
  });
  seedCaptured(h.store);
  return h;
}

const completedEvents = (h: Harness) =>
  h.store.events.filter((e) => e instanceof RefundTransitioned && e.data.state === "completed");

describe("K1 - the same key, both inside the claim transaction", () => {
  it("sends once: the loser answers unconfirmed", async () => {
    const h = lockstepClaims();
    const intent = await h.stored();
    intent.requestRefund(usd(400), "row-1", T0, "k-1");
    await h.store.save(intent, "tenant-a");

    const results = await Promise.all([h.refund(), h.refund()]);

    expect(h.provider.calls).toHaveLength(1);
    expect(results.map(answer).sort()).toEqual(["completed", "unconfirmed"]);
    expect(completedEvents(h)).toHaveLength(1);
  });
});

describe("K2 - the same key, both miss it at reservation", () => {
  it("makes one row and sends once", async () => {
    const h = harness();
    h.provider.onRefund = slow;
    seedCaptured(h.store);
    h.store.afterFind = barrier(2);

    const results = await Promise.all([h.refund(), h.refund()]);

    expect(await h.rows()).toHaveLength(1);
    expect(h.provider.calls).toHaveLength(1);
    expect(results.map(answer).sort()).toEqual(["completed", "unconfirmed"]);
  });
});

describe("K3 - two keys, both reserved before either claims", () => {
  it("sends one; the other row is failed as never sent and holds nothing", async () => {
    const h = lockstepClaims();

    const results = await Promise.all([
      h.refund({ idempotencyKey: "k-1", amountMinor: 300 }),
      h.refund({ idempotencyKey: "k-2", amountMinor: 300 }),
    ]);

    expect(h.provider.calls).toHaveLength(1);
    expect(results.map(answer).sort()).toEqual(["REFUND_UNCONFIRMED", "completed"]);
    const rows = await h.rows();
    expect(rows.map((r) => r.status).sort()).toEqual(["completed", "failed"]);
    expect(rows.find((r) => r.status === "failed")?.failureReason).toBe(
      "never sent: another refund is unconfirmed",
    );
    expect((await h.stored()).refundableMinor).toBe(700);
  });
});

/** Fails the first save that carries a refund row matching `when`, as a lost version race does. */
function conflictOnce(h: Harness, when: (status: string, sent: boolean) => boolean): () => number {
  let thrown = 0;
  h.store.beforeSave = (intent) => {
    const row = intent.refunds[0];
    if (thrown === 0 && row !== undefined && when(row.status, row.sentAt !== undefined)) {
      thrown += 1;
      throw new ConcurrencyError("unrelated writer");
    }
  };
  return () => thrown;
}

describe("K5 - two settlements of one row, both read it pending before either saves", () => {
  it("retries the loser: one completed event, one mail, nothing sent", async () => {
    const provider = new ReadingRefundProvider();
    provider.answer = "completed";
    const h = harness({ provider });
    seedCaptured(h.store);
    const intent = await h.stored();
    intent.requestRefund(usd(400), "row-1", T0, "k-1");
    intent.markSent("row-1", T0);
    await h.store.save(intent, "tenant-a");
    h.store.events.length = 0;
    // Both ask the provider first; only then are the two settlement reads lined up.
    const asked = barrier(2);
    provider.onRead = async () => {
      await asked();
      h.store.afterFind ??= barrier(2);
    };

    const results = await Promise.all([h.refund(), h.refund()]);

    expect(results.map(answer)).toEqual(["completed", "completed"]);
    expect(completedEvents(h)).toHaveLength(1);
    expect(h.ports.mails).toHaveLength(1);
    expect(provider.calls).toHaveLength(0);
  });
});

describe("K4 / K5 - an unrelated writer wins the version race once", () => {
  it("K4 the claim is retried and sends once", async () => {
    const h = harness();
    seedCaptured(h.store);
    const thrown = conflictOnce(h, (status, sent) => status === "pending" && sent);

    expect(answer(await h.refund())).toBe("completed");

    expect(thrown()).toBe(1);
    expect(h.provider.calls).toHaveLength(1);
  });

  it("K5 the settlement is retried: one completed event, one mail, one call", async () => {
    const h = harness();
    seedCaptured(h.store);
    const thrown = conflictOnce(h, (status) => status === "completed");

    expect(answer(await h.refund())).toBe("completed");

    expect(thrown()).toBe(1);
    expect((await h.rows())[0]?.status).toBe("completed");
    expect(completedEvents(h)).toHaveLength(1);
    expect(h.ports.mails).toHaveLength(1);
    expect(h.provider.calls).toHaveLength(1);
  });
});
