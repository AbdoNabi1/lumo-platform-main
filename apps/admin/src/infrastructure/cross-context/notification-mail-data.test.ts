import { describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  InMemoryEmailConnectionVault,
  InMemoryStoreEmailProvider,
  wireNotifications,
  type StoreEmailMessage,
} from "@platform/notifications";
import { addedLineSnapshot, OrderTotalsSnapshot, type Order } from "@platform/orders";
import { orderMailVariables } from "./notification-mail-data";

/**
 * Wave 3b-4b (D13): the rows of an order mail add up to its total. Through the real builder, the stored variables,
 * the real parser and the real renderer. Goods: 3 x 250.00 + 2 x 17.50 = 785.00.
 */
/** Not a key: the in-memory provider only wants its shape. */
const FAKE_KEY = ["re", "test", "0123456789abcdefghij"].join("_");

const line = (title: string, amountMinor: number, quantity: number) => ({
  quantity,
  snapshot: addedLineSnapshot({
    productId: title,
    variantId: `${title}-v`,
    sku: title,
    title,
    variantTitle: null,
    amountMinor,
    currency: "EGP",
  }),
});

interface Amounts {
  readonly discountMinor?: number;
  readonly shippingDiscountMinor?: number;
  readonly taxMinor?: number;
  readonly taxIncluded?: boolean;
  readonly totalMinor: number;
}

function orderOf(amounts: Amounts): Order {
  return {
    customerRef: "cust-1",
    currency: "EGP",
    orderNumber: { value: "#1042" },
    items: [line("train", 25_000, 3), line("bear", 1_750, 2)],
    totals: OrderTotalsSnapshot.create({
      subtotalMinor: 78_500,
      discountMinor: 0,
      taxMinor: 0,
      shippingMinor: 5_000,
      currency: "EGP",
      ...amounts,
    }),
  } as unknown as Order;
}

/** The order confirmation a shopper gets for these variables. */
async function mailText(variables: Record<string, string>): Promise<string> {
  const provider = new InMemoryStoreEmailProvider();
  const sent: StoreEmailMessage[] = [];
  const send = provider.send.bind(provider);
  provider.send = (credentials, message) => {
    sent.push(message);
    return send(credentials, message);
  };
  let ids = 0;
  const app = wireNotifications(
    {
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => `id-${(ids += 1)}` },
      clock: { now: () => new Date("2026-12-26T10:00:00.000Z") },
    },
    {
      store: {
        get: () => Promise.resolve({ storeName: "S", contactEmail: null, defaultLocale: "en" }),
      },
      emailVault: new InMemoryEmailConnectionVault(),
      emailProvider: provider,
      recipients: {
        resolve: () => Promise.resolve({ name: "Sara", email: "sara@c.test", language: "en" }),
      },
    },
  );
  const connected = await app.emailConnection.save({
    tenantId: "t1",
    expectedVersion: null,
    kind: "resend",
    fromEmail: "shop@nusuj.com",
    apiKey: FAKE_KEY,
    actorEmail: "staff@nusuj.com",
  });
  expect(connected.status).toBe(200);
  sent.length = 0;
  const result = await app.notifier.execute({
    tenantId: "t1",
    template: "order_confirmation",
    eventKey: "order-1",
    sourceRef: "orders:#1042",
    recipientRef: "cust-1",
    variables,
  });
  expect(result).toMatchObject({ ok: true, value: { status: "sent" } });
  return sent[0]?.text ?? "";
}

/** The money rows of the mail as `[label, minor units]`. */
function rows(text: string): [string, number][] {
  return [...text.matchAll(/^(Subtotal|Discount|Shipping|Taxes[^:]*|Total): (.+)$/gm)].map(
    (match) => [match[1] ?? "", Math.round(Number(match[2]?.replace(/[^\d.-]/g, "")) * 100)],
  );
}

describe("order mails add up (D13)", () => {
  it.each<[string, Amounts, [string, number][]]>([
    [
      "plain",
      { totalMinor: 83_500 },
      [
        ["Subtotal", 78_500],
        ["Shipping", 5_000],
        ["Taxes", 0],
        ["Total", 83_500],
      ],
    ],
    [
      "free shipping",
      { shippingDiscountMinor: 5_000, totalMinor: 78_500 },
      [
        ["Subtotal", 78_500],
        ["Shipping", 0],
        ["Taxes", 0],
        ["Total", 78_500],
      ],
    ],
    [
      "tax added",
      { taxMinor: 10_990, taxIncluded: false, totalMinor: 94_490 },
      [
        ["Subtotal", 78_500],
        ["Shipping", 5_000],
        ["Taxes", 10_990],
        ["Total", 94_490],
      ],
    ],
    [
      "tax inside the prices",
      { taxMinor: 9_640, taxIncluded: true, totalMinor: 83_500 },
      [
        ["Subtotal", 78_500],
        ["Shipping", 5_000],
        ["Taxes (included)", 9_640],
        ["Total", 83_500],
      ],
    ],
    [
      "a discount",
      { discountMinor: 7_850, totalMinor: 75_650 },
      [
        ["Subtotal", 78_500],
        ["Discount", -7_850],
        ["Shipping", 5_000],
        ["Taxes", 0],
        ["Total", 75_650],
      ],
    ],
    [
      "all together",
      {
        discountMinor: 7_850,
        shippingDiscountMinor: 5_000,
        taxMinor: 8_676,
        taxIncluded: true,
        totalMinor: 70_650,
      },
      [
        ["Subtotal", 78_500],
        ["Discount", -7_850],
        ["Shipping", 0],
        ["Taxes (included)", 8_676],
        ["Total", 70_650],
      ],
    ],
  ])("%s", async (_case, amounts, expected) => {
    expect.hasAssertions();
    const variables = orderMailVariables(orderOf(amounts));
    const shown = rows(await mailText(variables));
    expect(shown).toEqual(expected);
    // Subtotal - discount + shipping + (tax unless it is inside the prices) = total.
    const sum = shown
      .filter(([label]) => label !== "Total" && label !== "Taxes (included)")
      .reduce((total, [, minor]) => total + minor, 0);
    expect(sum).toBe(shown.at(-1)?.[1]);
    expect(variables["order_json"]?.includes("taxIncluded")).toBe(amounts.taxIncluded === true);
  });
});
