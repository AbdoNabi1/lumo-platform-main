import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const api = vi.hoisted(() => ({
  advanceFulfillment: vi.fn(),
  createFulfillment: vi.fn(),
  markFulfillmentShipped: vi.fn(),
  recordFulfillmentWebhook: vi.fn(),
  reserveFulfillment: vi.fn(),
}));
vi.mock("@/lib/api/fulfillment", () => api);

const next = vi.hoisted(() => ({ revalidatePath: vi.fn(), locale: "en" }));
vi.mock("next/cache", () => ({ revalidatePath: next.revalidatePath }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => ({ value: next.locale }) }),
}));

const actions = await import("./actions");
const { markFulfillmentShippedAction } = actions;

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

const IDLE = { status: "idle" } as const;
const IDS = { orderId: "order-1", fulfillmentOrderId: "ful-1" };
const ALL_SCREENS = [
  "/orders",
  "/orders/order-1",
  "/orders/order-1/fulfillment",
  "/orders/order-1/shipment",
];

function revalidated(): string[] {
  return next.revalidatePath.mock.calls.map((call) => String(call[0])).sort();
}

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  next.locale = "en";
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
        ...IDS,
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
    expect(revalidated()).toEqual(ALL_SCREENS);
  });

  it("all three omitted is a valid hand-off with an empty body", async () => {
    api.markFulfillmentShipped.mockResolvedValue({ outcome: "ok", data: {} });
    const result = await markFulfillmentShippedAction(IDLE, form(IDS));
    expect(result).toEqual({ status: "success" });
    expect(api.markFulfillmentShipped).toHaveBeenCalledWith("ful-1", {}, expect.any(String));
  });

  it("mints a fresh idempotency key per submit", async () => {
    api.markFulfillmentShipped.mockResolvedValue({ outcome: "ok", data: {} });
    await markFulfillmentShippedAction(IDLE, form(IDS));
    await markFulfillmentShippedAction(IDLE, form(IDS));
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
    expect(api.markFulfillmentShipped).not.toHaveBeenCalled();
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses an unsafe link and an over-long carrier per field, in the viewer's language, before any API call", async () => {
    next.locale = "ar";
    const result = await markFulfillmentShippedAction(
      IDLE,
      form({ ...IDS, carrierName: "c".repeat(101), trackingUrl: "javascript:alert(1)" }),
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

        const result = await markFulfillmentShippedAction(IDLE, form(IDS));

        expect(result).toEqual({
          status: "error",
          message: dictionary.fulfillmentLifecycle[key],
          fieldErrors: {},
        });
        expect(revalidated()).toEqual(ALL_SCREENS);
      }
    },
  );

  it("an old API's 404 is shown as unavailable, never as success, and the pages are still re-read", async () => {
    api.markFulfillmentShipped.mockResolvedValue({ outcome: "not_found" });
    const result = await markFulfillmentShippedAction(IDLE, form(IDS));
    expect(result.status).toBe("error");
    expect(result).toMatchObject({ message: en.fulfillmentLifecycle.errorNotAvailable });
    expect(revalidated()).toEqual(ALL_SCREENS);
  });

  it("a thrown rejection is an error, not an unhandled throw, and the pages are re-read", async () => {
    api.markFulfillmentShipped.mockRejectedValue(new Error("socket hang up"));
    const result = await markFulfillmentShippedAction(IDLE, form(IDS));
    expect(result).toEqual({
      status: "error",
      message: en.formErrors.unexpected,
      fieldErrors: {},
    });
    expect(revalidated()).toEqual(ALL_SCREENS);
  });

  it.each([
    [{ outcome: "forbidden" }, "forbidden"],
    [{ outcome: "unauthorized" }, "unauthorized"],
    [{ outcome: "error", message: "boom", status: 503 }, "unexpected"],
  ] as const)("%j shows the shared sentence and revalidates", async (outcome, key) => {
    api.markFulfillmentShipped.mockResolvedValue(outcome);
    const result = await markFulfillmentShippedAction(IDLE, form(IDS));
    expect(result).toMatchObject({ status: "error", message: en.formErrors[key] });
    expect(revalidated()).toEqual(ALL_SCREENS);
  });
});
