import { BusinessRuleError, Money, UniqueEntityId } from "@platform/domain";
import { describe, expect, it } from "vitest";
import { Charge } from "./charge";
import { PaymentIntent } from "./payment-intent";
import { Refund } from "./refund";
import { PaymentStatus, type PaymentStatusValue } from "./value-objects/payment-status";
import { PspToken } from "./value-objects/psp-token";

function money(amountMinor: number, currency = "EGP"): Money {
  const result = Money.create(amountMinor, currency);
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function token(): PspToken {
  const result = PspToken.create("tok_1");
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

const cash = (provider = "cod") =>
  PaymentIntent.createIntent(UniqueEntityId.from("pi-1"), "order-1", money(3_500), provider);

/** A cash intent in a state the use cases never make, to see each guard on its own. */
const stored = (
  status: PaymentStatusValue,
  has: { charge?: boolean; refund?: boolean; authorized?: boolean } = {},
) =>
  PaymentIntent.reconstitute(
    UniqueEntityId.from("pi-1"),
    "order-1",
    money(3_500),
    PaymentStatus.from(status),
    has.charge === true
      ? [Charge.create(UniqueEntityId.from("c-1"), money(3_500), token(), new Date(0))]
      : [],
    has.refund === true ? [Refund.create(UniqueEntityId.from("r-1"), money(1), new Date(0))] : [],
    1,
    { provider: "cod", ...(has.authorized === true ? { authorizedAmount: money(3_500) } : {}) },
  );

describe("PaymentIntent.reprice", () => {
  it("changes the cash to collect, up or down, and raises nothing", () => {
    const intent = cash();
    intent.reprice(money(5_000));
    expect(intent.amount.amountMinor).toBe(5_000);
    intent.reprice(money(1));
    expect(intent.amount.amountMinor).toBe(1);
    expect(intent.status.value).toBe("created");
    expect(intent.pullDomainEvents()).toEqual([]);
  });

  it("accepts the same amount again", () => {
    const intent = cash();
    intent.reprice(money(3_500));
    expect(intent.amount.amountMinor).toBe(3_500);
  });

  it.each([
    ["an online payment", () => cash("stripe")],
    ["a manual payment", () => cash("manual")],
    [
      "a legacy intent",
      () => PaymentIntent.create(UniqueEntityId.from("pi-1"), "order-1", money(3_500), "cod"),
    ],
    ["a collection under way", () => stored("capture_requested")],
    ["a captured payment", () => stored("captured")],
    ["a cancelled payment", () => stored("cancelled")],
    ["a payment with a charge", () => stored("created", { charge: true })],
    ["a payment with a refund", () => stored("created", { refund: true })],
    ["an authorized amount", () => stored("created", { authorized: true })],
  ])("refuses %s", (_name, make) => {
    const intent = make();
    expect(() => intent.reprice(money(5_000))).toThrow(BusinessRuleError);
    expect(intent.amount.amountMinor).toBe(3_500);
  });

  it.each([
    ["nothing", money(0)],
    ["another currency", money(5_000, "USD")],
  ])("refuses an amount of %s", (_name, amount) => {
    const intent = cash();
    expect(() => intent.reprice(amount)).toThrow(BusinessRuleError);
    expect(intent.amount.amountMinor).toBe(3_500);
  });
});
