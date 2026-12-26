import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TenantUnitOfWork } from "@platform/inventory";
import type { Notification } from "@platform/notifications";
import { InMemoryOrderEditRepository, type Order } from "@platform/orders";
import { logger } from "@platform/utils";
import { OrderEdits } from "../infrastructure/cross-context/order-edit";
import { OrderEditedNotificationAdapter } from "../infrastructure/cross-context/order-edited-notification.adapter";
import { adminStaff, HARNESS_TENANT } from "./testing/orders-harness";
import {
  refundHttpHarness,
  type HttpAnswer,
  type RefundHttpHarness,
} from "./testing/refund-http-harness";
import { controllerDriver, seedCatalogProduct } from "./testing/seed-catalog";
import {
  STORE_API_KEY,
  storeEmailHarness,
  type StoreEmailHarness,
} from "./testing/store-email-harness";

/**
 * Wave 3b-4b: the `order_updated` mail, over the real HTTP pipeline, contexts and templates, through the store's own
 * (recording) email account. A tee is 500.00 and a mug 300.00; shipping 50.00.
 */
const tenantId = HARNESS_TENANT;
const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";
const CUSTOMER = "mona@customer.test";

let h: RefundHttpHarness;
let mail: StoreEmailHarness;
let customerRef: string;
let catalog: Record<"tee" | "mug", { readonly productId: string; readonly variantId: string }>;

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  mail = await storeEmailHarness({
    tenantId,
    staffId: adminStaff.id,
    staffEmail: "owner@merchant.test",
    clock: { now: () => new Date("2026-12-26T10:00:00.000Z") },
  });
  h = await refundHttpHarness(undefined, {
    ...mail.deps,
    partialFulfillmentEnabled: true,
    notifications: { notify: () => Promise.resolve() },
  });
  const connected = await h.admin.emailConnection.save(adminStaff, {
    tenantId,
    expectedVersion: null,
    kind: "resend",
    fromEmail: "shop@merchant.test",
    apiKey: STORE_API_KEY,
  });
  expect(connected.status).toBe(200);
  // The connection's own test mail is not an order mail.
  mail.storeMail.length = 0;
  const registered = await h.admin.customers.registerCustomer(adminStaff, {
    tenantId,
    name: "Mona",
    email: CUSTOMER,
  });
  ({ customerId: customerRef } = registered.body as { readonly customerId: string });
  await speak("en");
  const seed = async (name: string, price: number) => {
    const made = await seedCatalogProduct(
      controllerDriver(h.admin.publicReads.products, tenantId),
      {
        sku: name,
        name,
        currency: "EGP",
        variants: [{ sku: `${name}-1`, priceAmountMinor: price }],
      },
    );
    return { productId: made.productId, variantId: made.variantId };
  };
  catalog = { tee: await seed("tee", 50_000), mug: await seed("mug", 30_000) };
});
const speak = async (language: "ar" | "en") => {
  const updated = await h.admin.customers.updateCustomerProfile(adminStaff, {
    tenantId,
    customerId: customerRef,
    language,
  });
  expect(updated.status).toBe(200);
};
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

interface Placed {
  readonly orderId: string;
  readonly tee: string;
  readonly mug: string;
}

/** Two tees and a mug to be paid in cash; `freeShipping` takes the 50.00 fee off again. */
async function place({ freeShipping = false } = {}): Promise<Placed> {
  const address = { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" };
  const items = (["tee", "mug"] as const).map((name) => ({
    productId: catalog[name].productId,
    variantRef: catalog[name].variantId,
    sku: `${name}-1`,
    variantTitle: null,
    name,
    unitPriceAmountMinor: name === "tee" ? 50_000 : 30_000,
    quantity: name === "tee" ? 2 : 1,
    discountMinor: 0,
  }));
  const totalMinor = 130_000 + (freeShipping ? 0 : 5_000);
  const created = await h.orders.createFromCheckout({
    tenantId,
    checkoutRef: crypto.randomUUID(),
    customerRef,
    currency: "EGP",
    items,
    billingAddress: address,
    shippingAddress: address,
    totals: {
      subtotalMinor: 130_000,
      discountMinor: 0,
      taxMinor: 0,
      shippingMinor: 5_000,
      ...(freeShipping ? { shippingDiscountMinor: 5_000 } : {}),
      totalMinor,
    },
  });
  const { orderId } = created.body as { readonly orderId: string };
  const opened = await h.payments.createIntentLifecycle({
    tenantId,
    orderRef: orderId,
    provider: "cod",
    amountMinor: totalMinor,
    currency: "EGP",
    allowStaffRecorded: false,
  });
  const { paymentIntentId } = opened.body as { readonly paymentIntentId: string };
  const linked = await h.orders.recordCheckoutPayment({
    tenantId,
    orderId,
    paymentRef: paymentIntentId,
  });
  expect(linked.status).toBe(200);
  const order = (await h.orders.getOrder({ tenantId, orderId })).body as Order;
  const [tee, mug] = order.items.map((item) => item.id.toString());
  return { orderId, tee: tee ?? "", mug: mug ?? "" };
}

/** One tee less than before and the mug gone: 500.00 and the fee. */
const changes = (order: Placed) => ({
  lines: [
    { orderItemId: order.tee, quantity: 1 },
    { orderItemId: order.mug, quantity: 0 },
  ],
  add: [],
});

/** Previews the change and answers the save of exactly that preview, not yet sent. */
async function prepared(
  order: Placed,
  over: Record<string, unknown> = {},
  change: object = changes(order),
): Promise<() => Promise<HttpAnswer>> {
  const preview = await h.send("POST", `/orders/${order.orderId}/edits/preview`, { body: change });
  expect(preview.status).toBe(200);
  const seen = preview.body as {
    readonly orderVersion: number;
    readonly after: { readonly totalMinor: number };
  };
  return () =>
    h.send("POST", `/orders/${order.orderId}/edits`, {
      body: {
        ...change,
        attemptId: A,
        orderVersion: seen.orderVersion,
        expectedTotalMinor: seen.after.totalMinor,
        notifyCustomer: true,
        ...over,
      },
    });
}

/** The mail runs after the answer; this lets everything already started finish. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
const delivery = async () => {
  const list = await h.send("GET", "/notifications");
  expect(list.status).toBe(200);
  const rows = (list.body["items"] ?? list.body["notifications"]) as { readonly id: string }[];
  return Promise.all(
    rows.map(async ({ id }) => {
      // The HTTP view leaves the variables and the reasons out, so the row is read through the controller.
      const found = await h.admin.notifications.get(adminStaff, { tenantId, notificationId: id });
      expect(found.status).toBe(200);
      const row = found.body as Notification;
      return {
        status: row.status.value,
        variables: row.variables,
        history: row.history.map((event) => ({ reason: event.reason })),
        stored: JSON.stringify(row),
      };
    }),
  );
};
/** No mail left, and nothing was recorded to be sent. */
const nothingMailed = async () => {
  await settled();
  expect(mail.storeMail).toEqual([]);
  expect(await delivery()).toEqual([]);
};
const oneMail = async () => {
  await vi.waitFor(() => expect(mail.storeMail).toHaveLength(1));
  await settled();
  expect(mail.storeMail).toHaveLength(1);
  return mail.storeMail[0]!;
};
/** The mail's text with plain spaces. */
const textOf = (message: { readonly text: string }) => message.text.replace(/\u00a0/g, " ");

describe("the order updated mail", () => {
  it("ticked: one mail with the new lines and total, without a removed product", async () => {
    const order = await place();
    expect((await (await prepared(order))()).status).toBe(200);
    const sent = await oneMail();
    expect(sent.to).toBe(CUSTOMER);
    expect(sent.subject).toMatch(/^Order .+ was updated$/);
    const text = textOf(sent);
    expect(text).toContain("tee x 1  EGP 500.00");
    expect(text).not.toContain("mug");
    expect(text).toContain("Subtotal: EGP 500.00\nShipping: EGP 50.00");
    expect(text).toContain("Total: EGP 550.00");
    expect(mail.platformMail).toEqual([]);
    expect(await delivery()).toMatchObject([
      { status: "sent", variables: { total_minor: "55000", customer_ref: customerRef } },
    ]);
  });

  it("shows free shipping as nothing, so that the rows add up", async () => {
    const order = await place({ freeShipping: true });
    expect((await (await prepared(order))()).status).toBe(200);
    expect(textOf(await oneMail())).toContain(
      "Shipping: EGP 0.00\nTaxes (included): EGP 0.00\nTotal: EGP 500.00",
    );
  });

  it("is written in the customer's language", async () => {
    await speak("ar");
    expect((await (await prepared(await place()))()).status).toBe(200);
    const sent = await oneMail();
    expect(sent.subject).toMatch(/^تم تعديل طلبك /);
    expect(sent.text).toContain("طلبك أصبح كالتالي");
  });

  it("carries neither reason of staff, in the mail or in what is stored of it", async () => {
    const order = await place();
    const change = {
      ...changes(order),
      discount: { valueType: "percentage", value: 10, reason: "DISCOUNT-SECRET" },
    };
    const save = await prepared(order, { reason: "EDIT-SECRET" }, change);
    expect((await save()).status).toBe(200);
    const sent = await oneMail();
    expect(textOf(sent)).toContain("Discount: -EGP 50.00");
    const [row] = await delivery();
    expect(row?.stored).toContain("order_updated");
    for (const said of [sent.subject, sent.text, sent.html ?? "", row?.stored ?? ""]) {
      expect(said).not.toContain("SECRET");
      expect(said).not.toContain(adminStaff.id);
    }
  });

  it.each([
    ["unticked", { notifyCustomer: false }],
    ["not said, as an older page sends it", { notifyCustomer: undefined }],
  ])("%s: no mail", async (_name, over) => {
    const save = await prepared(await place(), over);
    expect((await save()).status).toBe(200);
    await nothingMailed();
  });

  it("the same attempt again mails nothing more, ticked or not before", async () => {
    const order = await place();
    const save = await prepared(order);
    const first = await save();
    await oneMail();
    expect(await save()).toEqual(first);
    await settled();
    expect(mail.storeMail).toHaveLength(1);

    const quiet = await place();
    const unticked = await prepared(quiet, { attemptId: B, notifyCustomer: false });
    expect((await unticked()).status).toBe(200);
    const again = await h.send("POST", `/orders/${quiet.orderId}/edits`, {
      body: {
        ...changes(quiet),
        attemptId: B,
        orderVersion: 0,
        expectedTotalMinor: 55_000,
        notifyCustomer: true,
      },
    });
    expect(again.status).toBe(200);
    await settled();
    expect(mail.storeMail).toHaveLength(1);
  });

  it("two presses at once: one mail", async () => {
    const save = await prepared(await place());
    const [one, two] = await Promise.all([save(), save()]);
    expect([one.status, two]).toEqual([200, one]);
    await oneMail();
  });

  it("a save refused because the order changed mails nothing", async () => {
    const order = await place();
    const stale = await prepared(order);
    const other = await prepared(
      order,
      { attemptId: B, notifyCustomer: false },
      { lines: [], add: [], shippingMinor: 6_000 },
    );
    expect((await other()).status).toBe(200);
    expect(await stale()).toMatchObject({ status: 409, body: { code: "ORDER_EDIT_CHANGED" } });
    await nothingMailed();
  });

  it("a save that fails mails nothing, also when it fails at the commit", async () => {
    const save = await prepared(await place());
    const record = vi
      .spyOn(InMemoryOrderEditRepository.prototype, "insertIfAbsent")
      .mockRejectedValueOnce(new Error("database away"));
    expect((await save()).status).toBe(503);
    await nothingMailed();
    record.mockRestore();

    // The work is all done and the transaction then fails.
    const controller = h.admin.orderEdit as unknown as {
      readonly deps: { readonly tenantUnitOfWork: TenantUnitOfWork };
    };
    const unit = controller.deps.tenantUnitOfWork;
    const run = unit.run.bind(unit);
    const saving = vi.spyOn(OrderEdits.prototype, "save");
    vi.spyOn(unit, "run").mockImplementation(async (tenant, work) => {
      const before = saving.mock.calls.length;
      const result = await run(tenant, work);
      if (saving.mock.calls.length > before) throw new Error("commit failed");
      return result;
    });
    const next = await prepared(await place(), { attemptId: B });
    expect((await next()).status).toBe(503);
    expect(saving).toHaveBeenCalled();
    await settled();
    expect(mail.storeMail).toEqual([]);
  });

  it("a mailer that never answers does not hold the save", async () => {
    const send = vi.fn(() => new Promise<never>(() => undefined));
    mail.provider.send = send;
    const save = await prepared(await place());
    expect((await save()).status).toBe(200);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it.each([
    [
      "throws at once",
      () =>
        vi.fn(() => {
          throw new Error("no mailer");
        }),
    ],
    ["rejects", () => vi.fn(() => Promise.reject(new Error("no mailer")))],
  ])("a mail port that %s changes nothing of the answer", async (_name, port) => {
    const edited = port();
    vi.spyOn(OrderEditedNotificationAdapter.prototype, "edited").mockImplementation(edited);
    const save = await prepared(await place());
    expect((await save()).status).toBe(200);
    expect(edited).toHaveBeenCalledTimes(1);
    await settled();
  });

  it("a provider that refuses is recorded as failed, and the save answers the same", async () => {
    mail.provider.failNext("EMAIL_SENDER_REJECTED", "domain not verified");
    const save = await prepared(await place());
    expect((await save()).status).toBe(200);
    await vi.waitFor(async () => expect(await delivery()).toMatchObject([{ status: "failed" }]));
  });

  it("switched off: no mail, and the delivery log says why", async () => {
    const settings = await h.send("POST", "/notifications/settings", {
      body: {
        senderEmail: null,
        staffRecipients: [],
        disabledTemplates: ["order_updated"],
        expectedVersion: null,
      },
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    expect(settings.status).toBe(200);
    expect((await (await prepared(await place()))()).status).toBe(200);
    await vi.waitFor(async () => expect(await delivery()).toMatchObject([{ status: "cancelled" }]));
    expect((await delivery())[0]?.history.at(-1)?.reason).toBe("DISABLED");
    expect(mail.storeMail).toEqual([]);
  });

  it("the preview refuses the choice, and the save refuses one that is not yes or no", async () => {
    const order = await place();
    const preview = await h.send("POST", `/orders/${order.orderId}/edits/preview`, {
      body: { ...changes(order), notifyCustomer: true },
    });
    expect(preview.status).toBe(422);
    expect((await (await prepared(order, { notifyCustomer: "yes" }))()).status).toBe(422);
    await nothingMailed();
  });
});
