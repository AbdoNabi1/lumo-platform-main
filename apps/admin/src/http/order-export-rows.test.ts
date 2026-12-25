import { describe, expect, it } from "vitest";
import type { CustomerContact } from "@platform/identity";
import type { Order } from "@platform/orders";
import type { PaymentIntentSummary } from "@platform/payments";
import { codAmountOf, toOrderExportRowDto, toPackingSlipDto } from "./order-export-rows";

const PLACED_AT = new Date("2026-10-18T09:05:00.000Z");
const PENDING = [
  { type: "created", occurredAt: PLACED_AT },
  { type: "payment_requested", occurredAt: PLACED_AT },
];

function stubOrder(overrides: Record<string, unknown> = {}): Order {
  return {
    id: { toString: () => "o-1" },
    orderNumber: { value: "1001" },
    customerRef: "c-1",
    currency: "EGP",
    history: PENDING,
    paymentRef: "i-1",
    shippingAddress: {
      recipientName: "Mona Ali",
      phone: "+201012345678",
      line1: "1 Nile St",
      line2: "Apt 4",
      city: "Cairo",
      province: "EG-C",
      postalCode: "11511",
      country: "EG",
    },
    items: [
      {
        snapshot: { name: "T-shirt", variantTitle: "L", sku: "SKU-1" },
        quantity: 2,
        netQuantity: 2,
        lineTotal: { amountMinor: 40000 },
      },
      {
        snapshot: { name: "Cap", variantTitle: undefined, sku: undefined },
        quantity: 1,
        netQuantity: 1,
        lineTotal: { amountMinor: 5000 },
      },
    ],
    totals: {
      subtotalMinor: 45000,
      shippingMinor: 5000,
      discountMinor: 0,
      totalMinor: 50000,
      shippingMethod: "standard",
    },
    totalAmount: () => ({ amountMinor: 50000 }),
    ...overrides,
  } as unknown as Order;
}

const cod: PaymentIntentSummary = {
  id: "i-1",
  orderRef: "o-1",
  provider: "cod",
  status: "created",
  amountMinor: 50000,
  currency: "EGP",
  settlesAtPayTime: true,
  settledByOperatorConfirmation: true,
  collectedOnDelivery: true,
};
const card: PaymentIntentSummary = {
  ...cod,
  provider: "stripe",
  settlesAtPayTime: false,
  settledByOperatorConfirmation: false,
  collectedOnDelivery: false,
};
const contact: CustomerContact = {
  id: "c-1",
  name: "Mona",
  email: "mona@example.com",
  isGuest: false,
};

describe("codAmountOf (spec §1.4)", () => {
  it("is the total while a cash-on-delivery payment is pending, else 0", () => {
    expect(codAmountOf(stubOrder(), cod, 0)).toBe(50000);
    expect(codAmountOf(stubOrder(), card, 0)).toBe(0);
    expect(codAmountOf(stubOrder(), undefined, 0)).toBe(0);
    expect(
      codAmountOf(
        stubOrder({ history: [...PENDING, { type: "payment_received", occurredAt: PLACED_AT }] }),
        cod,
        0,
      ),
    ).toBe(0);
  });

  it("is 0 for a draft completed as paid (manual), even while its intent is still pending (Ruling 9)", () => {
    const manual = { ...cod, provider: "manual", collectedOnDelivery: false };
    for (const status of ["created", "captured", "cancelled"]) {
      expect(codAmountOf(stubOrder(), { ...manual, status }, 0)).toBe(0);
    }
  });

  it("is 0 when the cash was already received but the order is not yet marked paid", () => {
    expect(codAmountOf(stubOrder(), { ...cod, status: "captured" }, 0)).toBe(0);
  });

  it("is 0 for an intent that belongs to another order", () => {
    expect(codAmountOf(stubOrder(), { ...cod, orderRef: "o-2" }, 0)).toBe(0);
  });

  it("keeps the total when the intent was cancelled but the order still waits for payment", () => {
    expect(codAmountOf(stubOrder(), { ...cod, status: "cancelled" }, 0)).toBe(50000);
  });
});

describe("toOrderExportRowDto", () => {
  it("maps one order to one courier row", () => {
    expect(
      toOrderExportRowDto(stubOrder(), {
        fulfillmentStatus: "unfulfilled",
        contact,
        customerLabels: new Map([["c-1", "Mona"]]),
        intent: cod,
        annotations: { archivedAt: null, note: null, tags: [] },
        completedMinor: 0,
      }),
    ).toEqual({
      orderId: "o-1",
      orderNumber: "1001",
      createdAt: "2026-10-18T09:05:00.000Z",
      customerName: "Mona Ali",
      email: "mona@example.com",
      phone: "+201012345678",
      line1: "1 Nile St",
      line2: "Apt 4",
      city: "Cairo",
      province: "EG-C",
      country: "EG",
      items: [
        { title: "T-shirt", variantTitle: "L", sku: "SKU-1", quantity: 2 },
        { title: "Cap", variantTitle: null, sku: null, quantity: 1 },
      ],
      itemCount: 3,
      subtotalMinor: 45000,
      shippingMinor: 5000,
      discountMinor: 0,
      totalMinor: 50000,
      codAmountMinor: 50000,
      currency: "EGP",
      paymentStatus: "pending",
      paymentProvider: "cod",
      fulfillmentStatus: "unfulfilled",
      shippingMethod: "standard",
      tags: [],
      note: null,
    });
  });

  it("reads an order placed before totals were captured from its lines", () => {
    const row = toOrderExportRowDto(stubOrder({ totals: undefined, paymentRef: undefined }), {
      fulfillmentStatus: "unfulfilled",
      contact: undefined,
      customerLabels: new Map(),
      intent: undefined,
      annotations: undefined,
      completedMinor: 0,
    });
    expect(row).toMatchObject({
      subtotalMinor: 45000,
      shippingMinor: 0,
      discountMinor: 0,
      totalMinor: 50000,
      shippingMethod: null,
      paymentProvider: null,
      email: null,
    });
  });

  it("names the customer by label when the shopper typed no recipient", () => {
    const row = toOrderExportRowDto(
      stubOrder({
        shippingAddress: { line1: "1 Nile St", city: "Cairo", postalCode: "", country: "EG" },
      }),
      {
        fulfillmentStatus: "unfulfilled",
        contact,
        customerLabels: new Map([["c-1", "Mona"]]),
        intent: undefined,
        annotations: undefined,
        completedMinor: 0,
      },
    );
    expect(row).toMatchObject({ customerName: "Mona", phone: null, line2: null, province: null });
  });
});

describe("toPackingSlipDto", () => {
  it("carries the ship-to block, the lines and the cash to collect", () => {
    expect(
      toPackingSlipDto(stubOrder(), {
        customerLabels: new Map(),
        intent: cod,
        annotations: undefined,
        completedMinor: 0,
      }),
    ).toEqual({
      orderId: "o-1",
      orderNumber: "1001",
      createdAt: "2026-10-18T09:05:00.000Z",
      shipTo: {
        name: "Mona Ali",
        phone: "+201012345678",
        line1: "1 Nile St",
        line2: "Apt 4",
        city: "Cairo",
        province: "EG-C",
        postalCode: "11511",
        country: "EG",
      },
      lines: [
        { title: "T-shirt", variantTitle: "L", sku: "SKU-1", quantity: 2 },
        { title: "Cap", variantTitle: null, sku: null, quantity: 1 },
      ],
      note: null,
      codAmountMinor: 50000,
      currency: "EGP",
    });
  });
});

describe("tags and note (order operations Part 2)", () => {
  const annotations = { archivedAt: null, note: "Ring twice", tags: ["Gift", "VIP"] };

  it("fill the export row", () => {
    const row = toOrderExportRowDto(stubOrder(), {
      fulfillmentStatus: "unfulfilled",
      contact,
      customerLabels: new Map(),
      intent: cod,
      annotations,
      completedMinor: 0,
    });
    expect(row).toMatchObject({ tags: ["Gift", "VIP"], note: "Ring twice" });
  });

  it("fill the packing slip's note", () => {
    const slip = toPackingSlipDto(stubOrder(), {
      customerLabels: new Map(),
      intent: cod,
      annotations,
      completedMinor: 0,
    });
    expect(slip.note).toBe("Ring twice");
  });
});

describe("units refunded before they shipped (wave 3b-2b)", () => {
  it("are not packed, while the export keeps what was ordered", () => {
    const [shirt, cap] = stubOrder().items;
    const order = stubOrder({
      items: [
        { ...shirt, netQuantity: 1 },
        { ...cap, netQuantity: 0 },
      ],
    });
    const facts = {
      fulfillmentStatus: "unfulfilled" as const,
      contact,
      customerLabels: new Map<string, string>(),
      intent: undefined,
      annotations: undefined,
      completedMinor: 0,
    };
    expect(toPackingSlipDto(order, facts).lines).toMatchObject([{ title: "T-shirt", quantity: 1 }]);
    expect(toOrderExportRowDto(order, facts).items).toMatchObject([
      { quantity: 2 },
      { quantity: 1 },
    ]);
  });
});

describe("recorded refunds (wave 3b-1a R3: every reader derives the status with the money record)", () => {
  const facts = (completedMinor: number) => ({
    fulfillmentStatus: "unfulfilled" as const,
    contact,
    customerLabels: new Map<string, string>(),
    intent: cod,
    annotations: undefined,
    completedMinor,
  });

  it("prints partially_refunded / refunded and no cash to collect for a created-only history", () => {
    // total 50000, created-only history: the money record alone decides.
    expect(toOrderExportRowDto(stubOrder(), facts(12500))).toMatchObject({
      paymentStatus: "partially_refunded",
      codAmountMinor: 0,
    });
    expect(toOrderExportRowDto(stubOrder(), facts(50000))).toMatchObject({
      paymentStatus: "refunded",
      codAmountMinor: 0,
    });
  });

  it("keeps the no-refund pending row unchanged", () => {
    expect(toOrderExportRowDto(stubOrder(), facts(0))).toMatchObject({
      paymentStatus: "pending",
      codAmountMinor: 50000,
    });
  });

  it("prints no Collect amount on the packing slip for a partially refunded order", () => {
    const slip = toPackingSlipDto(stubOrder(), {
      customerLabels: new Map(),
      intent: cod,
      annotations: undefined,
      completedMinor: 2500,
    });
    expect(slip.codAmountMinor).toBe(0);
  });

  it("shows partially_refunded on a paid order's row", () => {
    const paid = stubOrder({
      history: [...PENDING, { type: "payment_received", occurredAt: PLACED_AT }],
    });
    expect(toOrderExportRowDto(paid, facts(2500))).toMatchObject({
      paymentStatus: "partially_refunded",
    });
  });
});
