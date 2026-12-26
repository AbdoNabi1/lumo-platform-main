import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import {
  fulfillmentDto,
  newApiOrder,
  oldApiOrder,
  partialFacts,
  untouchedFacts,
} from "@/lib/fulfillment/test-fixtures";
import { UNEXPECTED_CREATE_RESPONSE } from "@/lib/fulfillment/create-errors";
import { FULFILLMENT_UI_VERSION } from "@/lib/fulfillment/ui-version";

const api = vi.hoisted(() => ({
  advanceFulfillment: vi.fn(),
  createFulfillment: vi.fn(),
  fetchFulfillmentById: vi.fn(),
  fetchFulfillmentByOrder: vi.fn(),
  markFulfillmentShipped: vi.fn(),
  recordFulfillmentWebhook: vi.fn(),
  reserveFulfillment: vi.fn(),
}));
vi.mock("@/lib/api/fulfillment", () => api);

const orders = vi.hoisted(() => ({ fetchOrder: vi.fn() }));
vi.mock("@/lib/api/orders", () => orders);

const next = vi.hoisted(() => ({ revalidatePath: vi.fn(), locale: "en" }));
vi.mock("next/cache", () => ({ revalidatePath: next.revalidatePath }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => ({ value: next.locale }) }),
}));

const actions = await import("./actions");
const {
  advanceFulfillmentAction,
  createFulfillmentAction,
  markFulfillmentShippedAction,
  recordFulfillmentWebhookAction,
  reserveFulfillmentAction,
} = actions;

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

const IDLE = { status: "idle" } as const;
const IDS = { orderId: "order-1", fulfillmentOrderId: "ful-1" };
const CURRENT = { ...IDS, fulfillmentUiVersion: FULFILLMENT_UI_VERSION };
const SCREENS = [
  "/",
  "/analytics",
  "/orders",
  "/orders/order-1",
  "/orders/order-1/fulfillment",
  "/orders/order-1/fulfillments/ful-1",
  "/orders/order-1/shipment",
];

function revalidated(): string[] {
  return next.revalidatePath.mock.calls.map((call) => String(call[0])).sort();
}

/** Every API function that WRITES. A refusal before the API must leave all of them untouched. */
function mutationCalls(): number {
  return (
    api.advanceFulfillment.mock.calls.length +
    api.createFulfillment.mock.calls.length +
    api.markFulfillmentShipped.mock.calls.length +
    api.recordFulfillmentWebhook.mock.calls.length +
    api.reserveFulfillment.mock.calls.length
  );
}

/** Server state: the NEW API with partial support on, and the fulfilment `ful-1` belonging to order-1. */
function serve(options: { readonly partial?: boolean; readonly legacy?: boolean } = {}): void {
  orders.fetchOrder.mockResolvedValue({
    outcome: "ok",
    order:
      options.legacy === true
        ? oldApiOrder()
        : newApiOrder({ partial: options.partial ?? true, facts: untouchedFacts() }),
  });
  api.fetchFulfillmentById.mockResolvedValue({
    outcome: "ok",
    fulfillment: fulfillmentDto({ id: "ful-1" }),
  });
  api.fetchFulfillmentByOrder.mockResolvedValue({
    outcome: "ok",
    fulfillment: fulfillmentDto({ id: "ful-1" }),
  });
}

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  next.locale = "en";
  serve();
});

describe('the removed generic "Request shipment" action', () => {
  it("is no longer exported (nothing can dispatch the fake provider's route from the web)", () => {
    expect((actions as Record<string, unknown>)["shipFulfillmentAction"]).toBeUndefined();
  });
});

describe("markFulfillmentShippedAction", () => {
  it("trims the three optional facts, sends only the given ones and revalidates every screen on success", async () => {
    api.markFulfillmentShipped.mockResolvedValue({ outcome: "ok", data: {} });

    const result = await markFulfillmentShippedAction(
      IDLE,
      form({
        ...CURRENT,
        carrierName: "  Local Courier ",
        trackingNumber: "   ",
        trackingUrl: " https://c.example/t/1 ",
      }),
    );

    expect(result).toEqual({ status: "success" });
    expect(api.markFulfillmentShipped).toHaveBeenCalledTimes(1);
    expect(api.markFulfillmentShipped).toHaveBeenCalledWith(
      "ful-1",
      { carrierName: "Local Courier", trackingUrl: "https://c.example/t/1" },
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    );
    expect(revalidated()).toEqual(SCREENS);
  });

  it("all three omitted is a valid hand-off with an empty body", async () => {
    api.markFulfillmentShipped.mockResolvedValue({ outcome: "ok", data: {} });
    const result = await markFulfillmentShippedAction(IDLE, form(CURRENT));
    expect(result).toEqual({ status: "success" });
    expect(api.markFulfillmentShipped).toHaveBeenCalledWith("ful-1", {}, expect.any(String));
  });

  it("mints a fresh idempotency key per submit", async () => {
    api.markFulfillmentShipped.mockResolvedValue({ outcome: "ok", data: {} });
    await markFulfillmentShippedAction(IDLE, form(CURRENT));
    await markFulfillmentShippedAction(IDLE, form(CURRENT));
    const [first, second] = api.markFulfillmentShipped.mock.calls.map((call) => call[2] as string);
    expect(first).not.toBe(second);
  });

  it("takes the fulfillment id from the submission, never a stale closure (missing ids are refused before any call)", async () => {
    expect(await markFulfillmentShippedAction(IDLE, form({ orderId: "order-1" }))).toEqual({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: {},
    });
    expect(
      await markFulfillmentShippedAction(IDLE, form({ fulfillmentOrderId: "f" })),
    ).toMatchObject({
      status: "error",
    });
    expect(mutationCalls()).toBe(0);
    expect(orders.fetchOrder).not.toHaveBeenCalled();
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses an unsafe link and an over-long carrier per field, in the viewer's language, before any API call", async () => {
    next.locale = "ar";
    const result = await markFulfillmentShippedAction(
      IDLE,
      form({ ...CURRENT, carrierName: "c".repeat(101), trackingUrl: "javascript:alert(1)" }),
    );
    expect(result).toEqual({
      status: "error",
      message: ar.formErrors.invalid,
      fieldErrors: {
        carrierName: ar.fulfillmentLifecycle.errorFieldTooLong.replace("{max}", "100"),
        trackingUrl: ar.fulfillmentLifecycle.errorTrackingUrl,
      },
    });
    expect(api.markFulfillmentShipped).not.toHaveBeenCalled();
    // nothing reached the API, so nothing to re-read
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ["SHIPMENT_PROVIDER_UNAVAILABLE", "errorProviderUnavailable"],
    ["CARRIER_MANAGED", "errorCarrierManaged"],
    ["ALREADY_SHIPPED", "errorAlreadyShipped"],
    ["FULFILLMENT_NOT_SHIPPABLE", "errorNotShippable"],
    ["PAYMENT_REFUNDED", "errorPaymentRefunded"],
    ["ORDER_NOT_OPEN", "errorOrderNotOpen"],
  ] as const)(
    "a 409 %s shows the honest sentence (en and ar) and still revalidates every screen",
    async (code, key) => {
      for (const [dictionary, locale] of [
        [en, "en"],
        [ar, "ar"],
      ] as const) {
        next.locale = locale;
        next.revalidatePath.mockClear();
        api.markFulfillmentShipped.mockResolvedValue({
          outcome: "conflict",
          code,
          message: "RAW SERVER TEXT",
        });

        const result = await markFulfillmentShippedAction(IDLE, form(CURRENT));

        expect(result).toEqual({
          status: "error",
          message: dictionary.fulfillmentLifecycle[key],
          fieldErrors: {},
        });
        expect(revalidated()).toEqual(SCREENS);
      }
    },
  );

  it("an old API's 404 is shown as unavailable, never as success, and the pages are still re-read", async () => {
    api.markFulfillmentShipped.mockResolvedValue({ outcome: "not_found" });
    const result = await markFulfillmentShippedAction(IDLE, form(CURRENT));
    expect(result.status).toBe("error");
    expect(result).toMatchObject({ message: en.fulfillmentLifecycle.errorNotAvailable });
    expect(revalidated()).toEqual(SCREENS);
  });

  it("a thrown rejection is an error, not an unhandled throw, and the pages are re-read", async () => {
    api.markFulfillmentShipped.mockRejectedValue(new Error("socket hang up"));
    const result = await markFulfillmentShippedAction(IDLE, form(CURRENT));
    expect(result).toEqual({
      status: "error",
      message: en.formErrors.unexpected,
      fieldErrors: {},
    });
    expect(revalidated()).toEqual(SCREENS);
  });

  it.each([
    [{ outcome: "forbidden" }, "forbidden"],
    [{ outcome: "unauthorized" }, "unauthorized"],
    [{ outcome: "error", message: "boom", status: 503 }, "unexpected"],
  ] as const)("%j shows the shared sentence and revalidates", async (outcome, key) => {
    api.markFulfillmentShipped.mockResolvedValue(outcome);
    const result = await markFulfillmentShippedAction(IDLE, form(CURRENT));
    expect(result).toMatchObject({ status: "error", message: en.formErrors[key] });
    expect(revalidated()).toEqual(SCREENS);
  });
});

/** The guards every receiving fulfilment write shares: capability, UI version, ownership. */
const LIFECYCLE_WRITES = [
  {
    name: "markFulfillmentShippedAction",
    run: (data: FormData) => markFulfillmentShippedAction(IDLE, data),
    mutation: () => api.markFulfillmentShipped,
    extra: {},
  },
  {
    name: "reserveFulfillmentAction",
    run: (data: FormData) => reserveFulfillmentAction(IDLE, data),
    mutation: () => api.reserveFulfillment,
    extra: {},
  },
  {
    name: "advanceFulfillmentAction",
    run: (data: FormData) => advanceFulfillmentAction(IDLE, data),
    mutation: () => api.advanceFulfillment,
    extra: { toStatus: "confirmed" },
  },
  {
    name: "recordFulfillmentWebhookAction",
    run: (data: FormData) => recordFulfillmentWebhookAction(IDLE, data),
    mutation: () => api.recordFulfillmentWebhook,
    extra: { carrier: "c", eventId: "e", kind: "k" },
  },
] as const;

describe.each(LIFECYCLE_WRITES)("$name — capability, UI version and ownership guards", (write) => {
  const submit = (fields: Record<string, string>) => write.run(form({ ...write.extra, ...fields }));
  const okBody = { outcome: "ok", data: {} };

  it("re-reads the capability per request: a failed read refuses (fail closed), writes nothing and revalidates nothing", async () => {
    for (const failure of [
      { outcome: "error", message: "down" },
      { outcome: "unauthorized" },
      { outcome: "not_found" },
    ]) {
      orders.fetchOrder.mockResolvedValue(failure);
      const result = await submit(CURRENT);
      expect(result).toEqual({
        status: "error",
        message: en.fulfillmentGuard.capabilityUnavailable,
        fieldErrors: {},
      });
    }
    expect(mutationCalls()).toBe(0);
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("flag ON + no UI version (an old tab) is a localized reload-required refusal BEFORE any mutation", async () => {
    for (const [dictionary, locale] of [
      [en, "en"],
      [ar, "ar"],
    ] as const) {
      next.locale = locale;
      const result = await submit(IDS);
      expect(result).toEqual({
        status: "error",
        message: dictionary.fulfillmentGuard.reloadRequired,
        fieldErrors: {},
      });
    }
    // An outdated version string is the same as none.
    next.locale = "en";
    expect(await submit({ ...IDS, fulfillmentUiVersion: "w3b1b1" })).toMatchObject({
      message: en.fulfillmentGuard.reloadRequired,
    });
    expect(mutationCalls()).toBe(0);
    expect(api.fetchFulfillmentById).not.toHaveBeenCalled();
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("flag OFF: a form without the version still works (the stale-UI refusal exists only once partial is on)", async () => {
    serve({ partial: false });
    write.mutation().mockResolvedValue(okBody);
    expect(await submit(IDS)).toEqual({ status: "success" });
    expect(write.mutation()).toHaveBeenCalledTimes(1);
  });

  it("flag flipped true -> false under a pending current-version form: still allowed, judged by the server", async () => {
    serve({ partial: false });
    write.mutation().mockResolvedValue(okBody);
    expect(await submit(CURRENT)).toEqual({ status: "success" });
    expect(write.mutation()).toHaveBeenCalledTimes(1);
  });

  it("a fulfilment of ANOTHER order (hidden orderId is client-controlled) is refused without a write", async () => {
    api.fetchFulfillmentById.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-1", orderRef: "order-2" }),
    });
    const result = await submit(CURRENT);
    expect(result).toEqual({
      status: "error",
      message: en.fulfillmentGuard.notFound,
      fieldErrors: {},
    });
    expect(mutationCalls()).toBe(0);
  });

  it("a missing by-id route on a NEW API is a refusal, never a downgrade to the singular read", async () => {
    api.fetchFulfillmentById.mockResolvedValue({ outcome: "not_found" });
    expect(await submit(CURRENT)).toMatchObject({ message: en.fulfillmentGuard.notFound });
    api.fetchFulfillmentById.mockResolvedValue({ outcome: "error", message: "x" });
    expect(await submit(CURRENT)).toMatchObject({ message: en.fulfillmentGuard.unavailable });
    expect(api.fetchFulfillmentByOrder).not.toHaveBeenCalled();
    expect(mutationCalls()).toBe(0);
  });

  it("an OLD API validates ownership through the singular read: BOTH orderRef and id must match; the newest is never substituted", async () => {
    serve({ legacy: true });
    write.mutation().mockResolvedValue(okBody);

    // the singular read answers the NEWEST fulfilment: a different id from the submitted one
    api.fetchFulfillmentByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-9" }),
    });
    expect(await submit(IDS)).toMatchObject({ message: en.fulfillmentGuard.notFound });
    // right id, wrong order
    api.fetchFulfillmentByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-1", orderRef: "order-2" }),
    });
    expect(await submit(IDS)).toMatchObject({ message: en.fulfillmentGuard.notFound });
    // the read itself fails
    api.fetchFulfillmentByOrder.mockResolvedValue({ outcome: "error", message: "x" });
    expect(await submit(IDS)).toMatchObject({ message: en.fulfillmentGuard.unavailable });
    expect(mutationCalls()).toBe(0);

    api.fetchFulfillmentByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-1" }),
    });
    expect(await submit(IDS)).toEqual({ status: "success" });
    expect(write.mutation()).toHaveBeenCalledTimes(1);
    expect(api.fetchFulfillmentById).not.toHaveBeenCalled();
  });

  it("revalidates the whole fulfilment set (Home and Analytics included) after a refused write and after a throw", async () => {
    write.mutation().mockResolvedValue({ outcome: "conflict", message: "no", code: "X" });
    await submit(CURRENT);
    expect(revalidated()).toEqual(SCREENS);

    next.revalidatePath.mockClear();
    write.mutation().mockRejectedValue(new Error("socket hang up"));
    await submit(CURRENT);
    expect(revalidated()).toEqual(SCREENS);
  });
});

interface Line {
  readonly id: string;
  readonly productRef: string;
  readonly quantity: number;
  readonly variantRef?: string;
}

/** The create action's FormData for the given lines (with the current UI version unless overridden). */
function createForm(
  lines: readonly Line[],
  extra: Record<string, string> = { fulfillmentUiVersion: FULFILLMENT_UI_VERSION },
): FormData {
  const data = new FormData();
  data.append("orderRef", "order-1");
  for (const [key, value] of Object.entries(extra)) data.append(key, value);
  for (const line of lines) {
    data.append("includeItem", line.id);
    data.append(`productRef_${line.id}`, line.productRef);
    data.append(`quantity_${line.id}`, String(line.quantity));
    data.append(`orderItemRef_${line.id}`, line.id);
    if (line.variantRef !== undefined) data.append(`variantRef_${line.id}`, line.variantRef);
  }
  return data;
}

const A = { id: "a", productRef: "product-a", variantRef: "variant-a" } as const;
const B = { id: "b", productRef: "product-b" } as const;
const created = { outcome: "ok", data: { fulfillmentOrderId: "ful-new", status: "created" } };

describe("createFulfillmentAction — what it sends", () => {
  it("sends orderItemRef and the variantRef the order recorded, bound to the right line", async () => {
    api.createFulfillment.mockResolvedValue(created);

    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }]));

    expect(result).toEqual({ status: "success", fulfillmentOrderId: "ful-new" });
    expect(api.createFulfillment).toHaveBeenCalledWith(
      {
        orderRef: "order-1",
        items: [
          { productRef: "product-a", quantity: 2, orderItemRef: "a", variantRef: "variant-a" },
        ],
      },
      expect.any(String),
    );
  });

  it("omits variantRef when the line has none, and an empty ref is never sent", async () => {
    api.createFulfillment.mockResolvedValue(created);
    const data = createForm([
      { ...A, quantity: 1 },
      { ...B, quantity: 1 },
    ]);
    data.set("variantRef_a", "");

    await createFulfillmentAction(IDLE, data);

    const body = api.createFulfillment.mock.calls[0]?.[0] as { items: Record<string, unknown>[] };
    expect(body.items).toEqual([
      { productRef: "product-a", quantity: 1, orderItemRef: "a" },
      { productRef: "product-b", quantity: 1, orderItemRef: "b" },
    ]);
    expect(Object.keys(body.items[0] as object)).not.toContain("variantRef");
  });

  it("keeps each ref with its own line when the rows are submitted in another order", async () => {
    api.createFulfillment.mockResolvedValue(created);
    const data = new FormData();
    data.append("orderRef", "order-1");
    data.append("fulfillmentUiVersion", FULFILLMENT_UI_VERSION);
    for (const id of ["a", "b"]) {
      data.append(`productRef_${id}`, `product-${id}`);
      data.append(`quantity_${id}`, id === "a" ? "3" : "2");
      data.append(`orderItemRef_${id}`, id);
    }
    data.append("includeItem", "b");
    data.append("includeItem", "a");

    await createFulfillmentAction(IDLE, data);

    const body = api.createFulfillment.mock.calls[0]?.[0] as { items: unknown[] };
    expect(body.items).toEqual([
      { productRef: "product-b", quantity: 2, orderItemRef: "b" },
      { productRef: "product-a", quantity: 3, orderItemRef: "a" },
    ]);
  });

  it.each(["1e1", "1,5", "10abc"])(
    "a quantity of %j is not cut to a number that was not sent",
    async (typed) => {
      const data = createForm([{ ...A, quantity: 2 }]);
      data.set("quantity_a", typed);

      expect(await createFulfillmentAction(IDLE, data)).toMatchObject({ status: "error" });
      expect(mutationCalls()).toBe(0);
    },
  );

  it("reads a grouped quantity whole", async () => {
    api.createFulfillment.mockResolvedValue(created);
    const data = createForm([{ ...A, quantity: 2 }]);
    data.set("quantity_a", "1,000");

    await createFulfillmentAction(IDLE, data);

    expect(api.createFulfillment.mock.calls[0]?.[0]).toMatchObject({ items: [{ quantity: 1000 }] });
  });

  it("an empty selection and a non-positive quantity are validation errors with no API call and no read", async () => {
    const empty = new FormData();
    empty.append("orderRef", "order-1");
    expect(await createFulfillmentAction(IDLE, empty)).toEqual({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { items: en.formErrors.invalid },
    });
    expect(await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 0 }]))).toMatchObject({
      status: "error",
    });
    expect(mutationCalls()).toBe(0);
    expect(orders.fetchOrder).not.toHaveBeenCalled();
  });
});

describe("createFulfillmentAction — the created id", () => {
  it("success carries the CREATED fulfilment's id, never a lookup of the newest, and revalidates its exact route", async () => {
    api.createFulfillment.mockResolvedValue(created);

    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }]));

    expect(result).toEqual({ status: "success", fulfillmentOrderId: "ful-new" });
    // The only singular read is the old API's; a new API never looks up "the newest".
    expect(api.fetchFulfillmentByOrder).not.toHaveBeenCalled();
    expect(revalidated()).toEqual([
      "/",
      "/analytics",
      "/orders",
      "/orders/order-1",
      "/orders/order-1/fulfillment",
      "/orders/order-1/fulfillments/ful-new",
      "/orders/order-1/shipment",
    ]);
  });

  it("a 2xx without a usable id is an explicit error (never success, never navigation) but still revalidates: a write may have happened", async () => {
    api.createFulfillment.mockResolvedValue({
      outcome: "error",
      message: UNEXPECTED_CREATE_RESPONSE,
    });

    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }]));

    expect(result).toEqual({
      status: "error",
      message: en.fulfillmentGuard.unexpectedResponse,
      fieldErrors: {},
    });
    expect(revalidated()).toEqual(
      SCREENS.filter((path) => path !== "/orders/order-1/fulfillments/ful-1"),
    );
  });

  it.each([
    ["OVER_FULFILLMENT"],
    ["LEGACY_FULFILMENT_AMBIGUOUS"],
    ["PARTIAL_FULFILLMENT_DISABLED"],
    ["ORDER_NOT_OPEN"],
    ["PAYMENT_REFUNDED"],
  ] as const)(
    "a 409 %s shows its own sentence in en and ar, creates nothing and revalidates",
    async (code) => {
      for (const [dictionary, locale] of [
        [en, "en"],
        [ar, "ar"],
      ] as const) {
        next.locale = locale;
        next.revalidatePath.mockClear();
        api.createFulfillment.mockResolvedValue({
          outcome: "conflict",
          code,
          message: "RAW SERVER TEXT",
        });

        const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }]));

        expect(result).toEqual({
          status: "error",
          message: dictionary.fulfillmentCreateForm.errors[code],
          fieldErrors: {},
        });
        expect(next.revalidatePath).toHaveBeenCalled();
      }
    },
  );

  it("an unknown 409 code gets the generic conflict sentence, never the server's English text", async () => {
    api.createFulfillment.mockResolvedValue({
      outcome: "conflict",
      code: "SOMETHING_NEW",
      message: "RAW",
    });
    expect(await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }]))).toEqual({
      status: "error",
      message: en.formErrors.conflict,
      fieldErrors: {},
    });
  });

  it("a thrown rejection is an error and still revalidates", async () => {
    api.createFulfillment.mockRejectedValue(new Error("socket hang up"));
    expect(await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }]))).toMatchObject({
      status: "error",
      message: en.formErrors.unexpected,
    });
    expect(next.revalidatePath).toHaveBeenCalled();
  });
});

describe("createFulfillmentAction — capability per request (partial mode)", () => {
  it("re-reads the order on EVERY request, partial marker or not, and a failed read refuses without a POST", async () => {
    orders.fetchOrder.mockResolvedValue({ outcome: "error", message: "down" });

    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }]));

    expect(result).toEqual({
      status: "error",
      message: en.fulfillmentGuard.capabilityUnavailable,
      fieldErrors: {},
    });
    expect(orders.fetchOrder).toHaveBeenCalledWith("order-1");
    expect(mutationCalls()).toBe(0);
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("flag ON + a form without the current UI version is refused (reload) before ANY mutation", async () => {
    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 2 }], {}));
    expect(result).toMatchObject({ message: en.fulfillmentGuard.reloadRequired });
    expect(
      await createFulfillmentAction(
        IDLE,
        createForm([{ ...A, quantity: 2 }], { fulfillmentUiVersion: "w3b1b1" }),
      ),
    ).toMatchObject({ message: en.fulfillmentGuard.reloadRequired });
    expect(mutationCalls()).toBe(0);
  });

  it("flag ON: a subset is NOT blocked locally — the server is the judge of capacity", async () => {
    api.createFulfillment.mockResolvedValue(created);
    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 1 }]));
    expect(result.status).toBe("success");
    expect(api.createFulfillment).toHaveBeenCalledTimes(1);
  });

  it("flag flipped ON -> OFF under a pending partial form: a subset is refused locally (partial unavailable), no POST", async () => {
    serve({ partial: false });
    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 1 }]));
    expect(result).toEqual({
      status: "error",
      message: en.fulfillmentGuard.partialUnavailable,
      fieldErrors: {},
    });
    expect(mutationCalls()).toBe(0);
  });
});

describe("createFulfillmentAction — whole-order-only (new API, flag off)", () => {
  it("creates exactly the server's whole remaining and nothing less or more", async () => {
    orders.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: newApiOrder({ partial: false, facts: partialFacts() }),
    });
    api.createFulfillment.mockResolvedValue(created);

    // remaining per the SERVER: a 3, b 2 — not the ordered 5 / 2
    const whole = await createFulfillmentAction(
      IDLE,
      createForm(
        [
          { ...A, quantity: 3 },
          { ...B, quantity: 2 },
        ],
        {},
      ),
    );
    expect(whole.status).toBe("success");

    api.createFulfillment.mockClear();
    const stale = await createFulfillmentAction(
      IDLE,
      createForm(
        [
          { ...A, quantity: 5 },
          { ...B, quantity: 2 },
        ],
        {},
      ),
    );
    expect(stale).toMatchObject({ message: en.fulfillmentGuard.partialUnavailable });
    const subset = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 3 }], {}));
    expect(subset).toMatchObject({ message: en.fulfillmentGuard.partialUnavailable });
    expect(api.createFulfillment).not.toHaveBeenCalled();
  });

  it("when the server says no create is allowed, it is the server that refuses (409 rendered, no local guess)", async () => {
    orders.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: newApiOrder({
        partial: false,
        facts: untouchedFacts({
          canCreate: { allowed: false, reason: "PARTIAL_FULFILLMENT_DISABLED" },
        }),
      }),
    });
    api.createFulfillment.mockResolvedValue({
      outcome: "conflict",
      code: "PARTIAL_FULFILLMENT_DISABLED",
      message: "RAW",
    });

    const result = await createFulfillmentAction(IDLE, createForm([{ ...A, quantity: 1 }], {}));

    expect(result).toEqual({
      status: "error",
      message: en.fulfillmentCreateForm.errors.PARTIAL_FULFILLMENT_DISABLED,
      fieldErrors: {},
    });
    expect(api.createFulfillment).toHaveBeenCalledTimes(1);
  });
});

describe("createFulfillmentAction — an OLD API (capability absent): whole order only, no partial marker needed", () => {
  const wholeOrder = () =>
    createForm(
      [
        { ...A, quantity: 5 },
        { ...B, quantity: 2 },
      ],
      {},
    );

  beforeEach(() => {
    serve({ legacy: true });
    api.fetchFulfillmentByOrder.mockResolvedValue({ outcome: "not_found" });
    api.createFulfillment.mockResolvedValue(created);
  });

  it("the exact whole order after the singular read proves nothing exists IS created", async () => {
    expect(await createFulfillmentAction(IDLE, wholeOrder())).toEqual({
      status: "success",
      fulfillmentOrderId: "ful-new",
    });
    expect(api.createFulfillment).toHaveBeenCalledTimes(1);
  });

  it("a subset — with NO partial marker, like the legacy form — is refused before the POST", async () => {
    for (const lines of [
      [{ ...A, quantity: 3 }],
      [
        { ...A, quantity: 5 },
        { ...B, quantity: 1 },
      ],
      [{ ...A, quantity: 5 }],
    ]) {
      expect(await createFulfillmentAction(IDLE, createForm(lines, {}))).toEqual({
        status: "error",
        message: en.fulfillmentGuard.subsetUnsupported,
        fieldErrors: {},
      });
    }
    expect(mutationCalls()).toBe(0);
  });

  it("existing work and a failed singular read are visible refusals before the POST", async () => {
    api.fetchFulfillmentByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-1" }),
    });
    expect(await createFulfillmentAction(IDLE, wholeOrder())).toMatchObject({
      message: en.fulfillmentGuard.existingWork,
    });
    api.fetchFulfillmentByOrder.mockResolvedValue({ outcome: "error", message: "x" });
    expect(await createFulfillmentAction(IDLE, wholeOrder())).toMatchObject({
      message: en.fulfillmentGuard.unavailable,
    });
    api.fetchFulfillmentByOrder.mockResolvedValue({ outcome: "unauthorized" });
    expect(await createFulfillmentAction(IDLE, wholeOrder())).toMatchObject({
      message: en.fulfillmentGuard.unavailable,
    });
    expect(mutationCalls()).toBe(0);
  });

  it("a line without its order-line ref cannot be proven to be the whole order and is refused", async () => {
    const data = new FormData();
    data.append("orderRef", "order-1");
    for (const [id, product, quantity] of [
      ["a", "product-a", "5"],
      ["b", "product-b", "2"],
    ] as const) {
      data.append("includeItem", id);
      data.append(`productRef_${id}`, product);
      data.append(`quantity_${id}`, quantity);
    }
    expect(await createFulfillmentAction(IDLE, data)).toMatchObject({
      message: en.fulfillmentGuard.subsetUnsupported,
    });
    expect(mutationCalls()).toBe(0);
  });
});
