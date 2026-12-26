import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Wave 3b-4a: the edit blocks of the order read are optional in both directions and never fail the page.
const { cookiesMock } = vi.hoisted(() => ({ cookiesMock: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({ createRemoteJWKSet: vi.fn(() => ({})), jwtVerify: vi.fn() }));

const { fetchOrder } = await import("./orders");

const ORDER = {
  id: "00000000-0000-4000-8000-000000000001",
  orderNumber: "1001",
  currency: "EGP",
  totalMinor: 10000,
  status: "placed",
  createdAt: "2026-10-09T10:00:00.000Z",
  customerRef: "c",
  paymentStatus: "pending",
  fulfillmentStatus: "unfulfilled",
  paymentRef: null,
  paymentProvider: "cod",
  refundable: false,
  archivedAt: null,
  note: null,
  tags: [],
  items: [],
  history: [],
  totals: null,
  shippingAddress: null,
  billingAddress: null,
  shippingMethod: null,
  timelineEntries: [],
};
const record = {
  at: "2026-10-09T10:00:00.000Z",
  staffName: null,
  reason: null,
  added: [{ name: "Cap", variantTitle: null, from: 0, to: 2 }],
  removed: [],
  changed: [],
  beforeTotalMinor: 1,
  afterTotalMinor: 2,
};

const read = async (extra: Readonly<Record<string, unknown>>) => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ...ORDER, ...extra }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
  const result = await fetchOrder(ORDER.id);
  if (result.outcome !== "ok") throw new Error(`the read failed: ${result.outcome}`);
  return result.order;
};

beforeEach(() => {
  expect.hasAssertions();
  cookiesMock.mockResolvedValue({ get: () => undefined });
});
afterEach(() => vi.unstubAllGlobals());

describe("the edit blocks of an order", () => {
  it("an older API: neither", async () => {
    const order = await read({});
    expect("edit" in order).toBe(false);
    expect("edits" in order).toBe(false);
  });

  it("both, as sent", async () => {
    const edit = { allowed: true, orderVersion: 3 };
    const order = await read({ edit, edits: [record] });
    expect(order.edit).toEqual(edit);
    expect(order.edits).toEqual([record]);
  });

  it("a line with a SKU passes, and one with a bad SKU is not believed", async () => {
    const withSku = (sku: unknown) => [{ ...record, added: [{ ...record.added[0], sku }] }];
    expect((await read({ edits: withSku("CAP-1") })).edits).toEqual(withSku("CAP-1"));
    expect((await read({ edits: withSku(7) })).edits).toBeNull();
  });

  it('`null` stays "could not be read"', async () => {
    expect((await read({ edits: null })).edits).toBeNull();
  });

  it.each([
    ["not a list", {}],
    ["a record without its totals", [{ ...record, afterTotalMinor: undefined }]],
    ["a line without a quantity", [{ ...record, added: [{ name: "Cap", variantTitle: null }] }]],
  ])("edits that are %s: could not be read, never none", async (_name, edits) => {
    expect((await read({ edits })).edits).toBeNull();
  });

  it.each([null, "yes", {}, { allowed: "yes" }, { allowed: true, orderVersion: "3" }])(
    "a malformed edit block (%j) offers no edit",
    async (edit) => {
      expect("edit" in (await read({ edit }))).toBe(false);
    },
  );
});

describe("the custom discount of the edit block (wave 3b-4b)", () => {
  const terms = { valueType: "percentage", value: 10, reason: null, amountMinor: 100 };

  it.each([null, terms, { ...terms, valueType: "fixed", reason: "Loyal" }])(
    "%j passes",
    async (customDiscount) => {
      const edit = { allowed: true, orderVersion: 3, customDiscount };
      expect((await read({ edit })).edit).toEqual(edit);
    },
  );

  it.each([
    "10%",
    {},
    { ...terms, valueType: "free" },
    { ...terms, value: "10" },
    { ...terms, reason: 1 },
    { ...terms, amountMinor: undefined },
  ])("a malformed one (%j) offers no edit", async (customDiscount) => {
    const edit = { allowed: true, orderVersion: 3, customDiscount };
    expect("edit" in (await read({ edit }))).toBe(false);
  });
});

describe("the discount of an edit's record (wave 3b-4b)", () => {
  const terms = { valueType: "fixed", value: 100, reason: null, amountMinor: 100 };

  it.each([
    {},
    { customDiscountFrom: null, customDiscountTo: terms },
    { customDiscountFrom: terms, customDiscountTo: null },
    { customDiscountFrom: terms, customDiscountTo: terms },
  ])("%j passes", async (over) => {
    const edits = [{ ...record, ...over }];
    expect((await read({ edits })).edits).toEqual(edits);
  });

  it.each([
    ["only the old one", { customDiscountFrom: terms }],
    ["only the new one", { customDiscountTo: null }],
    ["terms without an amount", { customDiscountFrom: null, customDiscountTo: { value: 1 } }],
  ])("%s: could not be read, never none", async (_name, over) => {
    expect((await read({ edits: [{ ...record, ...over }] })).edits).toBeNull();
  });
});
