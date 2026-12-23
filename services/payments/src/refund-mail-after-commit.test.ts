import { describe, expect, it } from "vitest";
import { ConcurrencyError } from "@platform/utils";
import { CapturePaymentLifecycle } from "./application/payment-lifecycle.use-cases";
import { PaymentIntent } from "./domain/payment-intent";
import { UniqueEntityId } from "@platform/domain";
import { PaymentMethod, PspReference } from "./domain/value-objects/payment-references";
import { harness, MINUTE, seedCaptured, T0, usd } from "./test-support/refund-harness";

/** Wave 3b-2a (M11): the customer is told only after the refund or capture is committed. */

interface Told {
  readonly port: "orders" | "mail";
  /** Transactions open at the moment of the call. */
  readonly open: number;
  /** The stored intent status and first refund status, as another reader sees them then. */
  readonly stored: readonly (string | undefined)[];
}

/** A harness whose Orders and Notifications ports record the state they were called in. */
function watched(options: { readonly mailFails?: boolean } = {}) {
  const told: Told[] = [];
  const record = async (port: Told["port"]) => {
    const open = h.uow.open;
    const intent = await h.stored();
    told.push({ port, open, stored: [intent.status.value, intent.refunds[0]?.status] });
  };
  const ports = {
    reportPaymentOutcome: () => record("orders"),
    notify: async () => {
      await record("mail");
      if (options.mailFails === true) throw new Error("smtp down");
    },
  };
  const h: ReturnType<typeof harness> = harness({
    deps: { ordersPort: ports, notifications: ports },
  });
  return { h, told };
}

function refunding(options?: Parameters<typeof watched>[0]) {
  const made = watched(options);
  seedCaptured(made.h.store);
  return made;
}

/** A reservation claimed at T0 and left unconfirmed, 10 minutes ago. */
async function openRefund() {
  const made = refunding();
  const intent = await made.h.stored();
  intent.requestRefund(usd(400), "row-1", T0, "k-1");
  intent.markSent("row-1", T0);
  await made.h.store.save(intent, "tenant-a");
  made.h.clock.advance(10 * MINUTE);
  return made;
}

/** An authorised intent, not yet captured. */
function capturing() {
  const made = watched();
  const intent = PaymentIntent.createIntent(
    UniqueEntityId.from("pi-1"),
    "order-pi-1",
    usd(1000),
    "stripe",
  );
  const reference = PspReference.create("psp-ref-pi-1");
  const method = PaymentMethod.create("tok_seed", "visa");
  if (!reference.ok || !method.ok) throw new Error("invalid fixture");
  intent.markProcessing("seed-1", T0);
  intent.authorize(reference.value, method.value, 1000, "seed-2", T0);
  intent.pullDomainEvents();
  made.h.store.seed(intent);
  const capture = () =>
    new CapturePaymentLifecycle(made.h.deps).execute({
      tenantId: "tenant-a",
      paymentIntentId: "pi-1",
    });
  return { ...made, capture };
}

const REFUNDED: readonly Told[] = [
  { port: "orders", open: 0, stored: ["partially_refunded", "completed"] },
  { port: "mail", open: 0, stored: ["partially_refunded", "completed"] },
];

/** Makes the commit of transaction `run` fail. */
function failCommit(h: ReturnType<typeof harness>, run: number, error: Error): void {
  let failed = false;
  h.uow.beforeCommit = (n) => {
    if (n === run && !failed) {
      failed = true;
      throw error;
    }
  };
}

describe("refund mail is sent after the commit", () => {
  // Transactions of one card refund: 1 reserve, 2 claim, 3 settle.
  it("tells Orders and the customer with no transaction open, the refund already stored", async () => {
    const { h, told } = refunding();
    const result = await h.refund();
    expect(result.ok && result.value.state).toBe("completed");
    expect(told).toEqual(REFUNDED);
  });

  it("says nothing when the settlement's commit fails", async () => {
    const { h, told } = refunding();
    failCommit(h, 3, new Error("commit failed"));
    await expect(h.refund()).rejects.toThrow("commit failed");
    expect(told).toEqual([]);
  });

  it("carries nothing over from an attempt whose commit lost the race", async () => {
    const { h, told } = refunding();
    // The retry finds the row settled by the other writer, whose job the mail is.
    failCommit(h, 3, new ConcurrencyError("lost the race"));
    const result = await h.refund();
    expect(result.ok && result.value.state).toBe("completed");
    expect(told).toEqual([]);
  });

  it("sends one mail when the settlement is retried after a conflicting save", async () => {
    const { h, told } = refunding();
    let thrown = false;
    h.store.beforeSave = (intent) => {
      if (!thrown && intent.refunds[0]?.status === "completed") {
        thrown = true;
        throw new ConcurrencyError("unrelated writer");
      }
    };
    await h.refund();
    expect(thrown).toBe(true);
    expect(told).toEqual(REFUNDED);
  });

  it("a mail that fails changes neither the answer nor the refund", async () => {
    const { h } = refunding({ mailFails: true });
    const result = await h.refund();
    expect(result.ok && result.value.state).toBe("completed");
    expect((await h.rows())[0]?.status).toBe("completed");
  });

  it("staff 'paid' tells them after the commit", async () => {
    const { h, told } = await openRefund();
    await h.lifecycle.settleByStaff({
      tenantId: "tenant-a",
      paymentIntentId: "pi-1",
      refundId: "row-1",
      outcome: "paid",
      note: "seen",
      actorId: "staff-1",
    });
    expect(told).toEqual(REFUNDED);
  });

  it("staff 'paid' says nothing when its commit fails", async () => {
    const { h, told } = await openRefund();
    failCommit(h, 2, new Error("commit failed")); // 1 read, 2 decide
    await expect(
      h.lifecycle.settleByStaff({
        tenantId: "tenant-a",
        paymentIntentId: "pi-1",
        refundId: "row-1",
        outcome: "paid",
        note: "seen",
        actorId: "staff-1",
      }),
    ).rejects.toThrow("commit failed");
    expect(told).toEqual([]);
  });
});

describe("capture mail is sent after the commit", () => {
  const CAPTURED: readonly Told[] = [
    { port: "orders", open: 0, stored: ["captured", undefined] },
    { port: "mail", open: 0, stored: ["captured", undefined] },
  ];

  // Transactions of one capture: 1 reserve, 2 settle.
  it("tells them with no transaction open, the capture already stored", async () => {
    const { capture, told } = capturing();
    const result = await capture();
    expect(result.ok && result.value.status).toBe("captured");
    expect(told).toEqual(CAPTURED);
  });

  it("says nothing when the settlement's commit fails", async () => {
    const { h, capture, told } = capturing();
    failCommit(h, 2, new Error("commit failed"));
    await expect(capture()).rejects.toThrow("commit failed");
    expect(told).toEqual([]);
  });

  it("carries nothing over from an attempt whose commit lost the race", async () => {
    const { h, capture, told } = capturing();
    failCommit(h, 2, new ConcurrencyError("lost the race"));
    await capture();
    expect(told).toEqual([]);
  });

  it("tells them once: a capture that was already settled says nothing", async () => {
    const { capture, told } = capturing();
    await capture();
    await capture();
    expect(told).toEqual(CAPTURED);
  });
});
