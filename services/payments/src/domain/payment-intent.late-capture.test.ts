import { describe, expect, it } from "vitest";
import { Money, UniqueEntityId } from "@platform/domain";
import { PaymentIntent } from "./payment-intent";
import type { PaymentStatusValue } from "./value-objects/payment-status";

/** An intent walked along legal edges only. */
function intentAt(...path: PaymentStatusValue[]): PaymentIntent {
  const amount = Money.create(1000, "EGP");
  if (!amount.ok) throw new Error("invalid fixture");
  const intent = PaymentIntent.createIntent(
    UniqueEntityId.from("pi-1"),
    "order-1",
    amount.value,
    "paymob",
  );
  path.forEach((to, at) => intent.transition(to, `s-${at}`, new Date(0)));
  intent.pullDomainEvents();
  return intent;
}

const ids = () => {
  let n = 0;
  return () => `e-${(n += 1)}`;
};

describe("PaymentIntent.prepareProviderCapture (wave 3b-3b)", () => {
  it.each<[string, PaymentStatusValue[]]>([
    ["created", []],
    ["cancelled", ["cancelled"]],
    ["expired", ["processing", "authorized", "expired"]],
  ])("takes an intent that is %s to capture_requested, with the charge's id", (_from, path) => {
    const intent = intentAt(...path);

    intent.prepareProviderCapture(ids(), new Date(1), "777");

    expect(intent.status.value).toBe("capture_requested");
    expect(intent.providerTransactionRef).toBe("777");
  });

  it.each<[string, PaymentStatusValue[]]>([
    ["closed", ["cancelled", "closed"]],
    ["failed", ["processing", "failed"]],
  ])("refuses one that is %s", (_from, path) => {
    const intent = intentAt(...path);

    expect(() => intent.prepareProviderCapture(ids(), new Date(1), "777")).toThrow(
      /Cannot transition payment/,
    );
  });

  it("prepareDirectCapture, which a cash collection uses, still refuses a cancelled one", () => {
    expect(() => intentAt("cancelled").prepareDirectCapture(ids(), new Date(1))).toThrow(
      /Cannot transition payment/,
    );
  });
});
