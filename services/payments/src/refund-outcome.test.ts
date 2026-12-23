import { afterEach, describe, expect, it, vi } from "vitest";
import { RefundRefusedError } from "@platform/contracts";
import { logger } from "@platform/utils";
import { PaymentProviderUnavailableError } from "./application/ports";
import { PaymentController, type PaymentControllerDeps } from "./interfaces/payment.controller";
import {
  FakeRefundProvider,
  harness,
  MINUTE,
  ReadingRefundProvider,
  SECOND,
  seedCaptured,
  T0,
  usd,
  type HarnessOptions,
} from "./test-support/refund-harness";
import { staticProviders } from "./test-support/static-provider-resolver";

/** Wave 3b-2a (T2b): what one refund call answers, and when the provider is called at all. */

const COD = {
  settlesAtPayTime: true,
  deliversWebhooks: false,
  requiresMerchantCredentials: false,
  chargesOffSession: false,
};

function captured(options: HarnessOptions = {}) {
  const h = harness(options);
  seedCaptured(h.store);
  return h;
}

/** Runs `act` on a fresh copy of the stored intent and saves it — "someone else wrote meanwhile". */
async function meanwhile(
  h: ReturnType<typeof harness>,
  act: (intent: Awaited<ReturnType<ReturnType<typeof harness>["stored"]>>) => void,
): Promise<void> {
  const intent = await h.stored();
  act(intent);
  await h.store.save(intent, "tenant-a");
}

/** A reservation made and saved, not sent. Returns its id. */
async function reserved(h: ReturnType<typeof harness>, key = "k-1", amount = 400): Promise<string> {
  const id = `row-${key}`;
  await meanwhile(h, (intent) => void intent.requestRefund(usd(amount), id, h.clock.now(), key));
  return id;
}

/** A reservation claimed by an earlier attempt that never heard back. */
async function sent(h: ReturnType<typeof harness>, key = "k-1", amount = 400): Promise<string> {
  const id = await reserved(h, key, amount);
  await meanwhile(h, (intent) => void intent.markSent(id, h.clock.now()));
  return id;
}

/** A provider resolver that runs `before` when the lifecycle resolves the provider. */
function resolving(provider: FakeRefundProvider, before: () => Promise<void>) {
  return {
    ...staticProviders(provider),
    resolveForExisting: async () => {
      await before();
      return provider;
    },
  };
}

const value = (result: Awaited<ReturnType<ReturnType<typeof harness>["refund"]>>) => {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}`);
  return result.value;
};
const code = (result: Awaited<ReturnType<ReturnType<typeof harness>["refund"]>>) =>
  result.ok ? `ok:${result.value.state}` : result.error.code;

afterEach(() => vi.restoreAllMocks());

describe("a card refund: claim, then call, then settle", () => {
  it("commits the claim with no transaction open before it calls the provider", async () => {
    const h = captured();
    // The claim happens later than the reservation: sentAt must be the claim's time.
    h.uow.afterCommit = (run) => run === 1 && h.clock.advance(5 * SECOND);
    const seen: unknown[] = [];
    h.provider.onRefund = async () => {
      const [row] = await h.rows();
      seen.push({ open: h.uow.open, committed: h.uow.committed, sentAt: row?.sentAt });
    };

    const result = await h.refund();

    expect(seen).toEqual([{ open: 0, committed: 2, sentAt: new Date(T0.getTime() + 5 * SECOND) }]);
    const output = value(result);
    expect(output).toEqual({
      paymentIntentId: "pi-1",
      status: "partially_refunded",
      refundId: output.refundId,
      state: "completed",
      amountMinor: 400,
      currency: "USD",
    });
    expect(h.provider.calls).toEqual([
      {
        providerRef: "psp-ref-pi-1",
        amountMinor: 400,
        idempotencyKey: `pi-1:refund:${output.refundId}`,
        context: { refundId: output.refundId },
      },
    ]);
    expect(h.ports.mails).toHaveLength(1);
    expect(h.store.events.map((e) => (e as { data?: { state?: string } }).data?.state)).toEqual([
      "requested",
      "completed",
    ]);
  });

  it("stores the reservation as never sent until the claim", async () => {
    const h = captured();
    const seen: unknown[] = [];
    h.uow.afterCommit = (run) => {
      if (run === 1) void h.rows().then((rows) => seen.push(rows[0]?.sentAt ?? "never sent"));
    };
    await h.refund();
    expect(seen).toEqual(["never sent"]);
  });

  it("a proven refusal fails the row with its reason and answers REFUND_REFUSED", async () => {
    const h = captured();
    h.provider.onRefund = () => {
      throw new RefundRefusedError("Stripe refused the refund: charge already refunded");
    };

    const result = await h.refund();

    expect(code(result)).toBe("REFUND_REFUSED");
    const [row] = await h.rows();
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("Stripe refused the refund: charge already refunded");
    expect((await h.stored()).refundableMinor).toBe(1000);
    expect(h.ports.mails).toEqual([]);
    expect(h.ports.reports).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["an Error", new Error("socket hang up")],
    ["a TypeError", new TypeError("fetch failed")],
    ["an abort", new DOMException("aborted", "AbortError")],
    ["a server error", Object.assign(new Error("500"), { status: 500 })],
    ["a thrown string", "boom"],
    ["something only named RefundRefusedError", { name: "RefundRefusedError", message: "no" }],
  ])("%s leaves the refund unconfirmed and writes nothing", async (_name, thrown) => {
    const h = captured();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    h.provider.onRefund = () => {
      throw thrown;
    };

    const result = await h.refund();

    const output = value(result);
    expect(output.state).toBe("unconfirmed");
    expect(output.status).toBe("captured");
    const [row] = await h.rows();
    expect(row?.status).toBe("pending");
    expect(row?.sentAt).toEqual(T0);
    expect((await h.stored()).refundableMinor).toBe(600);
    expect(h.uow.runs).toBe(2);
    expect(h.ports.mails).toEqual([]);
    expect(h.ports.reports).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "refund not confirmed",
      expect.objectContaining({
        tenantId: "tenant-a",
        paymentIntentId: "pi-1",
        refundId: output.refundId,
      }),
    );
  });

  it("does not send when more than 60 s passed since the claim (N6)", async () => {
    const h = captured();
    h.uow.afterCommit = (run) => run === 2 && h.clock.advance(60 * SECOND + 1);
    const result = await h.refund();
    expect(value(result).state).toBe("unconfirmed");
    expect(h.provider.calls).toHaveLength(0);
    expect((await h.rows())[0]?.status).toBe("pending");
  });

  it("still sends exactly 60 s after the claim", async () => {
    const h = captured();
    h.uow.afterCommit = (run) => run === 2 && h.clock.advance(60 * SECOND);
    expect(value(await h.refund()).state).toBe("completed");
    expect(h.provider.calls).toHaveLength(1);
  });

  it("a claim that cannot be committed calls nobody", async () => {
    const h = captured();
    h.uow.beforeCommit = (run) => {
      if (run === 2) throw new Error("database gone");
    };
    await expect(h.refund()).rejects.toThrow("database gone");
    expect(h.provider.calls).toHaveLength(0);
  });
});

describe("the provider cannot be resolved (T-release)", () => {
  const unavailable = () =>
    Promise.reject(new PaymentProviderUnavailableError("stripe", "no credentials"));

  it("fails the never-sent row, calls nobody and answers REFUND_REFUSED", async () => {
    const provider = new FakeRefundProvider();
    const h = captured({
      provider,
      deps: { providers: { ...staticProviders(provider), resolveForExisting: unavailable } },
    });

    expect(code(await h.refund())).toBe("REFUND_REFUSED");

    const [row] = await h.rows();
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("never sent: provider unavailable");
    expect(row?.sentAt).toBeUndefined();
    expect(provider.calls).toHaveLength(0);
    expect((await h.stored()).refundableMinor).toBe(1000);
  });

  it.each<[string, Parameters<typeof meanwhile>[1], string, string | undefined]>([
    [
      "completed",
      (i) => i.completeRefund(i.refunds[0]!.id.toString(), "evt-x", T0),
      "ok:completed",
      undefined,
    ],
    [
      "failed",
      (i) => i.failRefund(i.refunds[0]!.id.toString(), "evt-x", T0, "declined"),
      "REFUND_REFUSED",
      "declined",
    ],
  ])("leaves a row already %s as it is", async (status, act, expected, reason) => {
    const provider = new FakeRefundProvider();
    const h: ReturnType<typeof harness> = captured({
      provider,
      deps: {
        providers: {
          ...staticProviders(provider),
          resolveForExisting: async () => {
            await meanwhile(h, act);
            return unavailable();
          },
        },
      },
    });

    expect(code(await h.refund())).toBe(expected);

    const [row] = await h.rows();
    expect(row?.status).toBe(status);
    expect(row?.failureReason).toBe(reason);
  });

  it("leaves a row another sender claimed meanwhile and answers unconfirmed", async () => {
    const provider = new FakeRefundProvider();

    const h: ReturnType<typeof harness> = captured({
      provider,
      deps: {
        providers: {
          ...staticProviders(provider),
          resolveForExisting: async () => {
            await meanwhile(h, (i) => void i.markSent(i.refunds[0]!.id.toString(), T0));
            return unavailable();
          },
        },
      },
    });

    expect(code(await h.refund())).toBe("ok:unconfirmed");
    expect((await h.rows())[0]?.status).toBe("pending");
  });
});

describe("what changed between the reservation and the claim", () => {
  function changed(act: Parameters<typeof meanwhile>[1]) {
    const provider = new FakeRefundProvider();

    const h: ReturnType<typeof harness> = captured({
      provider,
      deps: { providers: resolving(provider, () => meanwhile(h, act)) },
    });
    return h;
  }
  const first = (i: { refunds: readonly { id: { toString(): string } }[] }) =>
    i.refunds[0]!.id.toString();

  it.each<[string, Parameters<typeof meanwhile>[1], string]>([
    ["claimed by someone else", (i) => void i.markSent(first(i), T0), "ok:unconfirmed"],
    ["completed", (i) => i.completeRefund(first(i), "evt-x", T0), "ok:completed"],
    ["failed", (i) => i.failRefund(first(i), "evt-x", T0, "declined"), "REFUND_REFUSED"],
  ])("the row was %s: no call, answers accordingly", async (_name, act, expected) => {
    const h = changed(act);
    expect(code(await h.refund())).toBe(expected);
    expect(h.provider.calls).toHaveLength(0);
  });

  it("another refund was sent: this row is failed as never sent, in the claim transaction (N4)", async () => {
    const h = changed((intent) => {
      intent.requestRefund(usd(100), "other", T0, "k-other");
      intent.markSent("other", T0);
    });

    expect(code(await h.refund())).toBe("REFUND_UNCONFIRMED");

    const mine = (await h.rows()).find((r) => r.idempotencyKey === "k-1");
    expect(mine?.status).toBe("failed");
    expect(mine?.failureReason).toBe("never sent: another refund is unconfirmed");
    expect(h.provider.calls).toHaveLength(0);
    expect((await h.stored()).refundableMinor).toBe(900);
  });
});

describe("the same key comes back for a sent refund: ask, never send", () => {
  it("reads what became of it: completed", async () => {
    const provider = new ReadingRefundProvider();
    const h = captured({ provider });
    const id = await sent(h);
    provider.answer = "completed";

    const output = value(await h.refund());

    expect(output).toMatchObject({ state: "completed", refundId: id, amountMinor: 400 });
    expect(provider.reads).toEqual([
      { providerRef: "psp-ref-pi-1", refundId: id, amountMinor: 400, sentAt: T0 },
    ]);
    expect(provider.calls).toHaveLength(0);
    expect((await h.rows())[0]?.status).toBe("completed");
    expect(h.ports.mails).toHaveLength(1);
  });

  it("reads what became of it: refused", async () => {
    const provider = new ReadingRefundProvider();
    const h = captured({ provider });
    await sent(h);
    provider.answer = "refused";

    expect(code(await h.refund())).toBe("REFUND_REFUSED");

    const [row] = await h.rows();
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("the provider reports the refund was not paid");
    expect(provider.calls).toHaveLength(0);
  });

  it.each([
    ["the provider does not know", () => {}],
    [
      "the read fails",
      () => {
        throw new Error("read timeout");
      },
    ],
  ])("stays unconfirmed when %s", async (_name, onRead) => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const provider = new ReadingRefundProvider();
    provider.onRead = onRead;
    const h = captured({ provider });
    await sent(h);

    expect(code(await h.refund())).toBe("ok:unconfirmed");
    expect(provider.calls).toHaveLength(0);
    expect((await h.rows())[0]?.status).toBe("pending");
  });

  it("stays unconfirmed for a provider that cannot be asked", async () => {
    const h = captured();
    await sent(h);
    expect(code(await h.refund())).toBe("ok:unconfirmed");
    expect(h.provider.calls).toHaveLength(0);
  });

  it("stays unconfirmed, and keeps the row, when the provider cannot be resolved", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const provider = new FakeRefundProvider();
    const h = captured({
      provider,
      deps: {
        providers: {
          ...staticProviders(provider),
          resolveForExisting: () => Promise.reject(new Error("credentials removed")),
        },
      },
    });
    await sent(h);

    expect(code(await h.refund())).toBe("ok:unconfirmed");
    expect((await h.rows())[0]?.status).toBe("pending");
  });
});

describe("answers that arrive after someone else settled the row", () => {
  it("never turns a row staff failed into a paid one: logs and answers REFUND_REFUSED (N8)", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const h = captured();
    h.provider.onRefund = () =>
      meanwhile(h, (i) =>
        i.failRefund(i.refunds[0]!.id.toString(), "evt-x", T0, "staff: not paid"),
      );

    expect(code(await h.refund())).toBe("REFUND_REFUSED");

    const [row] = await h.rows();
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("staff: not paid");
    expect(h.ports.mails).toEqual([]);
    expect(error).toHaveBeenCalledWith("provider reports completed for a refund recorded failed", {
      tenantId: "tenant-a",
      paymentIntentId: "pi-1",
      refundId: row?.id.toString(),
    });
  });

  it.each([
    ["completes", () => {}],
    [
      "refuses",
      () => {
        throw new RefundRefusedError("no");
      },
    ],
  ])("a provider that %s a row already completed changes nothing", async (_name, answer) => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    const h = captured();
    h.provider.onRefund = async () => {
      await meanwhile(h, (i) => i.completeRefund(i.refunds[0]!.id.toString(), "evt-x", T0));
      answer();
    };

    expect(code(await h.refund())).toBe("ok:completed");
    expect((await h.rows())[0]?.status).toBe("completed");
    expect(h.ports.mails).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });
});

describe("refunds recorded without a provider call", () => {
  it("cash on delivery is recorded, never unconfirmed", async () => {
    const h = captured({ capabilities: COD });
    expect(value(await h.refund()).state).toBe("completed");
    expect(h.provider.calls).toHaveLength(0);
    expect((await h.rows())[0]?.sentAt).toBeUndefined();
  });

  it("a cash row the backfill marked as sent is recorded too, without asking anyone", async () => {
    const provider = new ReadingRefundProvider();
    const h = captured({ provider, capabilities: COD });
    await sent(h);
    expect(value(await h.refund()).state).toBe("completed");
    expect(provider.reads).toEqual([]);
    expect(provider.calls).toHaveLength(0);
  });

  it("an intent with no provider reference is recorded without a call", async () => {
    const h = harness();
    seedCaptured(h.store, "pi-1", { pspReference: false });
    expect(value(await h.refund()).state).toBe("completed");
    expect(h.provider.calls).toHaveLength(0);
  });
});

describe("one open refund per payment (M6)", () => {
  it("another key on the same payment is refused; another payment is not held up", async () => {
    const h = captured();
    seedCaptured(h.store, "pi-2");
    await sent(h);

    expect(code(await h.refund({ idempotencyKey: "k-2", amountMinor: 100 }))).toBe(
      "REFUND_UNCONFIRMED",
    );
    expect(await h.rows()).toHaveLength(1);
    expect(code(await h.refund({ paymentIntentId: "pi-2", idempotencyKey: "k-2" }))).toBe(
      "ok:completed",
    );
  });
});

describe("PaymentController.refundLifecycle", () => {
  const controllerFor = (h: ReturnType<typeof harness>) =>
    new PaymentController({
      refundPaymentLifecycle: h.lifecycle,
    } as unknown as PaymentControllerDeps);
  const input = {
    tenantId: "tenant-a",
    paymentIntentId: "pi-1",
    amountMinor: 400,
    currency: "USD",
    idempotencyKey: "k-1",
  };

  it("answers 200 for completed", async () => {
    const response = await controllerFor(captured()).refundLifecycle(input);
    expect(response.status).toBe(200);
  });

  it("answers 202 for unconfirmed", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const h = captured();
    h.provider.onRefund = () => {
      throw new Error("timeout");
    };
    const response = await controllerFor(h).refundLifecycle(input);
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ state: "unconfirmed" });
  });

  it.each([
    ["refused", "REFUND_REFUSED"],
    ["blocked", "REFUND_UNCONFIRMED"],
  ])("answers 409 when %s", async (kind, expected) => {
    const h = captured();
    if (kind === "refused") {
      h.provider.onRefund = () => {
        throw new RefundRefusedError("no");
      };
    } else {
      await sent(h, "k-open");
      h.clock.advance(MINUTE);
    }
    const response = await controllerFor(h).refundLifecycle(input);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: expected });
  });
});
