import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";
import { PAGE_PRINCIPAL_FIELD, PAGE_TENANT_FIELD } from "@/lib/returns/page-account";

// Wave 3b-4a: what the edit actions refuse to send. The happy path and the answers are the page's tests.
const mocks = vi.hoisted(() => ({
  previewOrderEdit: vi.fn(),
  saveOrderEdit: vi.fn(),
  readSession: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("@/lib/api/order-edit", () => ({
  previewOrderEdit: mocks.previewOrderEdit,
  saveOrderEdit: mocks.saveOrderEdit,
}));
vi.mock("@/lib/auth/session", () => ({ readSession: mocks.readSession }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

const { previewOrderEditAction, saveOrderEditAction } = await import("./edit-actions");

const ORDER = "00000000-0000-4000-8000-000000000001";
const ITEM = "00000000-0000-4000-8000-000000000002";
const PRODUCT = "00000000-0000-4000-8000-000000000003";
const VARIANT = "00000000-0000-4000-8000-000000000004";
const ATTEMPT = "00000000-0000-4000-8000-000000000005";
const good = { lines: [{ orderItemId: ITEM, quantity: 0 }], add: [] };

const form = (over: Readonly<Record<string, string>> = {}) => {
  const data = new FormData();
  const fields = {
    orderId: ORDER,
    changes: JSON.stringify(good),
    attemptId: ATTEMPT,
    orderVersion: "3",
    expectedTotalMinor: "1000",
    reason: "  phoned  ",
    [PAGE_TENANT_FIELD]: "shop",
    [PAGE_PRINCIPAL_FIELD]: "me",
    ...over,
  };
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  mocks.readSession.mockResolvedValue({ tenantId: "shop", principalId: "me" });
  mocks.saveOrderEdit.mockResolvedValue({ outcome: "forbidden" });
  mocks.previewOrderEdit.mockResolvedValue({ outcome: "forbidden" });
});

const BAD_CHANGES: readonly (readonly [string, unknown])[] = [
  ["nothing asked", { lines: [], add: [] }],
  ["no add list", { lines: [] }],
  ["an extra key", { ...good, price: 1 }],
  ["a negative quantity", { lines: [{ orderItemId: ITEM, quantity: -1 }], add: [] }],
  ["half a unit", { lines: [{ orderItemId: ITEM, quantity: 1.5 }], add: [] }],
  ["too many units", { lines: [{ orderItemId: ITEM, quantity: 10_000 }], add: [] }],
  ["a line that is no id", { lines: [{ orderItemId: "1", quantity: 1 }], add: [] }],
  ["a priced line", { lines: [{ orderItemId: ITEM, quantity: 1, unitPriceMinor: 1 }], add: [] }],
  [
    "none of a new line",
    { lines: [], add: [{ productId: PRODUCT, variantId: VARIANT, quantity: 0 }] },
  ],
  ["a new line without a variant", { lines: [], add: [{ productId: PRODUCT, quantity: 1 }] }],
  ["a negative fee", { lines: [], add: [], shippingMinor: -1 }],
  ["a fee past INT4", { lines: [], add: [], shippingMinor: 2_147_483_648 }],
  ["101 lines", { lines: Array(101).fill({ orderItemId: ITEM, quantity: 1 }), add: [] }],
  ...(
    [
      ["an extra key", { valueType: "fixed", value: 1, reason: null, amountMinor: 1 }],
      ["no reason key", { valueType: "fixed", value: 1 }],
      ["another type", { valueType: "free", value: 1, reason: null }],
      ["no amount", { valueType: "fixed", value: 0, reason: null }],
      ["half a piaster", { valueType: "fixed", value: 1.5, reason: null }],
      ["too large an amount", { valueType: "fixed", value: 10_000_001, reason: null }],
      ["0 percent", { valueType: "percentage", value: 0, reason: null }],
      ["101 percent", { valueType: "percentage", value: 101, reason: null }],
      ["a blank reason", { valueType: "fixed", value: 1, reason: "" }],
      ["an untrimmed reason", { valueType: "fixed", value: 1, reason: " x " }],
      ["a long reason", { valueType: "fixed", value: 1, reason: "x".repeat(256) }],
      ["a reason that is no text", { valueType: "fixed", value: 1, reason: 1 }],
      ["not terms at all", "10%"],
    ] as const
  ).map(([name, discount]) => [`a discount with ${name}`, { ...good, discount }] as const),
];

const GOOD_DISCOUNTS = [
  null,
  { valueType: "fixed", value: 10_000_000, reason: "x".repeat(255) },
  { valueType: "percentage", value: 100, reason: null },
] as const;

describe("the posted edit", () => {
  it.each(BAD_CHANGES)("%s: neither previewed nor saved", async (_name, changes) => {
    expect(await previewOrderEditAction(ORDER, changes)).toMatchObject({ status: "refused" });
    expect(await saveOrderEditAction(form({ changes: JSON.stringify(changes) }))).toEqual({
      status: "refused",
      code: "VALIDATION",
    });
    expect(mocks.previewOrderEdit).not.toHaveBeenCalled();
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
  });

  it.each([
    ["orderId", "../x"],
    ["changes", "not json"],
    ["attemptId", ""],
    ["orderVersion", ""],
    ["orderVersion", "-1"],
    ["expectedTotalMinor", "1e3"],
    ["expectedTotalMinor", "2147483648"],
    ["reason", "x".repeat(501)],
    ["notifyCustomer", "yes"],
    ["notifyCustomer", ""],
  ])("%s = %s: not sent", async (name, value) => {
    expect(await saveOrderEditAction(form({ [name]: value }))).toEqual({
      status: "refused",
      code: "VALIDATION",
    });
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
  });

  it.each(GOOD_DISCOUNTS)("a discount of %j alone is previewed and saved", async (discount) => {
    const changes = { lines: [], add: [], discount };
    await previewOrderEditAction(ORDER, changes);
    await saveOrderEditAction(form({ changes: JSON.stringify(changes) }));
    expect(mocks.previewOrderEdit).toHaveBeenCalledWith(ORDER, changes);
    expect(mocks.saveOrderEdit).toHaveBeenCalledWith(ORDER, expect.objectContaining(changes));
  });

  it.each([true, false])("the choice to tell the customer (%s) is sent", async (notify) => {
    await saveOrderEditAction(form({ notifyCustomer: String(notify) }));
    expect(mocks.saveOrderEdit).toHaveBeenCalledWith(
      ORDER,
      expect.objectContaining({ notifyCustomer: notify }),
    );
  });

  it("a preview takes no choice to tell the customer", async () => {
    expect(await previewOrderEditAction(ORDER, { ...good, notifyCustomer: true })).toMatchObject({
      status: "refused",
    });
    expect(mocks.previewOrderEdit).not.toHaveBeenCalled();
  });

  it("sends exactly the edit, the reason trimmed", async () => {
    await saveOrderEditAction(form());
    expect(mocks.saveOrderEdit).toHaveBeenCalledWith(ORDER, {
      ...good,
      attemptId: ATTEMPT,
      orderVersion: 3,
      expectedTotalMinor: 1000,
      reason: "phoned",
    });
  });
});

describe("the account the page was opened with", () => {
  it.each([
    ["another account", { tenantId: "shop", principalId: "you" }, en.returnGuard.accountChanged],
    ["another shop", { tenantId: "other", principalId: "me" }, en.returnGuard.accountChanged],
    ["signed out", null, en.formErrors.unauthorized],
  ])("%s: nothing is sent", async (_name, session, message) => {
    mocks.readSession.mockResolvedValue(session);
    expect(await saveOrderEditAction(form())).toEqual({
      status: "refused",
      code: "ACCOUNT",
      message,
    });
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("a page that names none: reload", async () => {
    expect(await saveOrderEditAction(form({ [PAGE_TENANT_FIELD]: "" }))).toEqual({
      status: "refused",
      code: "RELOAD_REQUIRED",
    });
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
  });
});

describe("what goes stale", () => {
  it("a preview revalidates nothing", async () => {
    await previewOrderEditAction(ORDER, good);
    expect(mocks.previewOrderEdit).toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ["saved", { outcome: "ok", data: {} }],
    ["moved", { outcome: "conflict", code: "ORDER_EDIT_CHANGED" }],
    ["refused as asked", { outcome: "invalid", code: "EMPTY_ORDER", fields: [] }],
    ["gone", { outcome: "not_found" }],
  ])("%s: the orders list and the order", async (_name, answer) => {
    mocks.saveOrderEdit.mockResolvedValue(answer);
    await saveOrderEditAction(form());
    expect(mocks.revalidatePath.mock.calls).toEqual([["/orders"], [`/orders/${ORDER}`]]);
  });

  // a page read again now may fail too, and would take the form and its "Try again" with it
  it.each([
    ["the call threw", () => Promise.reject(new Error("gone"))],
    ["the API did not answer", () => Promise.resolve({ outcome: "error", message: "down" })],
    [
      "the API said it saved nothing",
      () => Promise.resolve({ outcome: "error", status: 503, code: "ORDER_EDIT_UNAVAILABLE" }),
    ],
    ["the session ended", () => Promise.resolve({ outcome: "unauthorized" })],
    ["no permission", () => Promise.resolve({ outcome: "forbidden" })],
  ])("%s: nothing is read again", async (_name, answer) => {
    mocks.saveOrderEdit.mockImplementation(answer);
    await saveOrderEditAction(form());
    expect(mocks.saveOrderEdit).toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});
