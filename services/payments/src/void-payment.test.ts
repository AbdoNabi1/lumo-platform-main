import { describe, expect, it } from "vitest";
import { UniqueEntityId } from "@platform/domain";
import { CapturePaymentLifecycle } from "./application/payment-lifecycle.use-cases";
import { RecordWebhook } from "./application/record-webhook.use-case";
import { VoidPayment } from "./application/void-payment.use-case";
import { PaymentIntent } from "./domain/payment-intent";
import { PaymentMethod, PspReference } from "./domain/value-objects/payment-references";
import { InMemoryProcessedWebhookStore } from "./infrastructure/in-memory-port-adapters";
import { FakeRefundProvider, harness, seedCaptured, T0, usd } from "./test-support/refund-harness";

/** Wave 3b-3b: a cancelled order's payment is cancelled at the provider too, not in our record alone. */
class CancellingProvider extends FakeRefundProvider {
  readonly cancels: { readonly ref: string; readonly key: string }[] = [];
  onCancel: () => void | Promise<void> = () => {};
  override async cancel(ref = "", key = ""): Promise<void> {
    this.cancels.push({ ref, key });
    await this.onCancel();
  }
}

type Stage = "created" | "unopened" | "authorized" | "capture_requested";

function setup(stage: Stage | "captured") {
  const provider = new CancellingProvider();
  const h = harness({ provider });
  if (stage === "captured") {
    seedCaptured(h.store);
  } else {
    const intent = PaymentIntent.createIntent(
      UniqueEntityId.from("pi-1"),
      "order-1",
      usd(1000),
      "stripe",
    );
    if (stage === "created") intent.recordProviderIntent("psp-1");
    if (stage === "authorized" || stage === "capture_requested") {
      const reference = PspReference.create("psp-1");
      const method = PaymentMethod.create("tok_seed", "visa");
      if (!reference.ok || !method.ok) throw new Error("invalid fixture");
      intent.markProcessing("s-1", T0);
      intent.authorize(reference.value, method.value, 1000, "s-2", T0);
    }
    if (stage === "capture_requested") intent.requestCapture("s-3", T0);
    intent.pullDomainEvents();
    h.store.seed(intent);
  }
  const voided = (tenantId = "tenant-a") =>
    new VoidPayment(h.deps).execute({ tenantId, paymentIntentId: "pi-1" });
  return { ...h, provider, voided };
}

describe("VoidPayment", () => {
  it.each(["created", "authorized"] as const)(
    "%s: cancels at the provider, outside any transaction, then in our record",
    async (stage) => {
      const t = setup(stage);
      let open = -1;
      t.provider.onCancel = () => {
        open = t.uow.open;
      };

      expect(await t.voided()).toMatchObject({
        ok: true,
        value: { status: "cancelled", providerCancelled: true },
      });

      expect(open).toBe(0);
      expect(t.provider.cancels).toEqual([{ ref: "psp-1", key: "pi-1:cancel" }]);
      expect((await t.stored()).status.value).toBe("cancelled");
      expect(t.ports.reports).toEqual(["cancelled"]);
    },
  );

  it("asks no provider about a payment it never opened there", async () => {
    const t = setup("unopened");
    expect(await t.voided()).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(t.provider.cancels).toEqual([]);
  });

  it("a provider that cannot cancel (Paymob) or does not answer: our record is cancelled all the same", async () => {
    const t = setup("created");
    t.provider.onCancel = () => {
      throw new Error("no such call");
    };
    expect(await t.voided()).toMatchObject({
      ok: true,
      value: { status: "cancelled", providerCancelled: false },
    });
  });

  it("a card hold the provider did not release stays visible as authorized", async () => {
    const t = setup("authorized");
    t.provider.onCancel = () => {
      throw new Error("timeout");
    };
    expect(await t.voided()).toMatchObject({
      ok: true,
      value: { status: "authorized", providerCancelled: false },
    });
    expect((await t.stored()).status.value).toBe("authorized");
  });

  it.each(["capture_requested", "captured"] as const)(
    "%s: money is taken or on its way, so nothing is asked and nothing changes",
    async (stage) => {
      const t = setup(stage);
      expect(await t.voided()).toMatchObject({ ok: true, value: { status: stage } });
      expect(t.provider.cancels).toEqual([]);
      expect((await t.stored()).status.value).toBe(stage);
    },
  );

  it("the customer is authorized while we ask: the hold was released with it, so it is cancelled", async () => {
    const t = setup("created");
    t.provider.onCancel = async () => {
      const intent = await t.stored();
      intent.markProcessing("c-1", T0);
      intent.transition("authorized", "c-2", T0);
      await t.store.save(intent, "tenant-a");
    };
    expect(await t.voided()).toMatchObject({ ok: true, value: { status: "cancelled" } });
  });

  it("the provider's own callback cancelled it while we asked: once is enough", async () => {
    const t = setup("created");
    t.provider.onCancel = async () => {
      const intent = await t.stored();
      intent.transition("cancelled", "c-1", T0);
      await t.store.save(intent, "tenant-a");
    };
    expect(await t.voided()).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(t.ports.reports).toEqual([]);
  });

  it("another merchant's payment is not found", async () => {
    const t = setup("created");
    expect((await t.voided("tenant-b")).ok).toBe(false);
    expect(t.provider.cancels).toEqual([]);
  });

  it("the provider says it took the money after all: written down, and a repeat changes nothing", async () => {
    const t = setup("authorized");
    await t.voided();
    const webhook = new RecordWebhook({
      ...t.deps,
      processedWebhooks: new InMemoryProcessedWebhookStore(),
      captureSettlement: new CapturePaymentLifecycle(t.deps),
    });
    const told = (eventId: string) =>
      webhook.execute({
        tenantId: "tenant-a",
        paymentIntentId: "psp-1",
        provider: "stripe",
        eventId,
        kind: "captured",
      });
    expect(await told("evt-1")).toMatchObject({ ok: true, value: { status: "captured" } });
    expect(await told("evt-2")).toMatchObject({ ok: true, value: { status: "captured" } });
    expect((await t.stored()).charges).toHaveLength(1);
  });
});
