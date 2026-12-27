import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";

const shipping = vi.hoisted(() => ({
  advanceShipment: vi.fn(),
  createShipment: vi.fn(),
  recordShipmentWebhook: vi.fn(),
  retryShipment: vi.fn(),
  updateShipmentTracking: vi.fn(),
}));
vi.mock("@/lib/api/shipping", () => shipping);
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => ({ value: "ar" }) }),
}));

const actions = await import("./actions");
const {
  advanceShipmentAction,
  createShipmentAction,
  recordShipmentWebhookAction,
  retryShipmentAction,
  updateShipmentTrackingAction,
} = actions;

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
});

it("the generic fake-label actions are gone (create and void a label have no web entry point)", () => {
  const exported = actions as Record<string, unknown>;
  expect(exported["createShipmentLabelAction"]).toBeUndefined();
  expect(exported["voidShipmentLabelAction"]).toBeUndefined();
});

it("advance shows the use-cancel message too", async () => {
  shipping.advanceShipment.mockResolvedValue({
    outcome: "conflict",
    code: "CARRIER_USE_CANCEL",
    message: "x",
  });
  const result = await advanceShipmentAction(
    { status: "idle" },
    form({ orderId: "o1", shipmentId: "s1", toStatus: "cancelled" }),
  );
  expect(result).toMatchObject({
    status: "error",
    message: ar.carrierShipping.errors.CARRIER_USE_CANCEL,
  });
});

it("other conflicts keep the existing form-state projection", async () => {
  shipping.advanceShipment.mockResolvedValue({ outcome: "conflict", message: "stale" });
  const result = await advanceShipmentAction(
    { status: "idle" },
    form({ orderId: "o1", shipmentId: "s1", toStatus: "cancelled" }),
  );
  expect(result).toEqual({ status: "error", message: "stale", fieldErrors: {} });
});

it("a settings-map code is localised through carrierErrorMessage", async () => {
  shipping.advanceShipment.mockResolvedValue({
    outcome: "conflict",
    code: "CARRIER_NOT_AVAILABLE",
    message: "CARRIER_NOT_AVAILABLE: backend English",
  });
  const result = await advanceShipmentAction(
    { status: "idle" },
    form({ orderId: "o1", shipmentId: "s1", toStatus: "cancelled" }),
  );
  expect(result).toEqual({
    status: "error",
    message: "بوسطة مش متاحة على المنصة لسه.",
    fieldErrors: {},
  });
});

it("an unknown code falls back to the localised unexpected message", async () => {
  shipping.advanceShipment.mockResolvedValue({
    outcome: "error",
    code: "SOMETHING_NEW",
    message: "raw backend english",
  });
  const result = await advanceShipmentAction(
    { status: "idle" },
    form({ orderId: "o1", shipmentId: "s1", toStatus: "cancelled" }),
  );
  expect(result).toEqual({
    status: "error",
    message: ar.formErrors.unexpected,
    fieldErrors: {},
  });
});

it("a 422 invalid result keeps its field errors", async () => {
  shipping.advanceShipment.mockResolvedValue({
    outcome: "invalid",
    code: "VALIDATION",
    message: "bad",
    fields: [{ field: "shipmentId", message: "bad id" }],
  });
  const result = await advanceShipmentAction(
    { status: "idle" },
    form({ orderId: "o1", shipmentId: "s1", toStatus: "cancelled" }),
  );
  expect(result).toMatchObject({ status: "error" });
  expect(result.status === "error" && result.fieldErrors).toEqual({ shipmentId: "bad id" });
});

it("a shipment mirrors into the fulfilment status: a write revalidates Home, Analytics and every fulfilment route too", async () => {
  shipping.advanceShipment.mockResolvedValue({ outcome: "ok", data: {} });
  await advanceShipmentAction(
    { status: "idle" },
    form({ orderId: "o1", shipmentId: "s1", toStatus: "cancelled" }),
  );
  for (const path of [
    "/",
    "/analytics",
    "/orders",
    "/orders/o1",
    "/orders/o1/fulfillment",
    "/orders/o1/shipment",
  ]) {
    expect(revalidatePath).toHaveBeenCalledWith(path);
  }
});

// T3-2: every action that REACHES the shipping API revalidates the whole fulfilment set — a refusal reveals stale
// facts and a timeout or rejection may follow a real state change. A failure before the API is reached does not.
const SCREENS = [
  "/",
  "/analytics",
  "/orders",
  "/orders/o1",
  "/orders/o1/fulfillment",
  "/orders/o1/shipment",
];
const PER_ID_PATTERN = "/orders/[orderId]/fulfillments/[fulfillmentId]";
const calledWith = (path: string) => revalidatePath.mock.calls.some((call) => call[0] === path);

const reaching = [
  {
    name: "create",
    run: () =>
      createShipmentAction(
        { status: "idle" },
        form({
          orderId: "o1",
          fulfillmentRef: "ful-9",
          packageReference: "p1",
          packageItemRefs: "a",
          packageWeightGrams: "100",
        }),
      ),
    api: () => shipping.createShipment,
    exactFulfilment: "ful-9",
  },
  {
    name: "tracking",
    run: () =>
      updateShipmentTrackingAction(
        { status: "idle" },
        form({ orderId: "o1", shipmentId: "s1", description: "Scanned" }),
      ),
    api: () => shipping.updateShipmentTracking,
  },
  {
    name: "retry",
    run: () => retryShipmentAction({ status: "idle" }, form({ orderId: "o1", shipmentId: "s1" })),
    api: () => shipping.retryShipment,
  },
  {
    name: "webhook",
    run: () =>
      recordShipmentWebhookAction(
        { status: "idle" },
        form({ orderId: "o1", shipmentId: "s1", carrier: "c", eventId: "e", kind: "k" }),
      ),
    api: () => shipping.recordShipmentWebhook,
  },
  {
    name: "advance",
    run: () =>
      advanceShipmentAction(
        { status: "idle" },
        form({ orderId: "o1", shipmentId: "s1", toStatus: "cancelled" }),
      ),
    api: () => shipping.advanceShipment,
  },
] as const;

describe.each(reaching)("$name shipment action revalidates every API-reaching outcome", (entry) => {
  const outcomes: ReadonlyArray<readonly [string, () => void]> = [
    ["ok", () => entry.api().mockResolvedValue({ outcome: "ok", data: {} })],
    [
      "a refusal (conflict)",
      () => entry.api().mockResolvedValue({ outcome: "conflict", message: "stale" }),
    ],
    [
      "a network error",
      () => entry.api().mockResolvedValue({ outcome: "error", message: "timeout" }),
    ],
    ["a rejected call", () => entry.api().mockRejectedValue(new Error("socket hang up"))],
  ];

  it.each(outcomes)("%s", async (_name, arrange) => {
    arrange();
    const result = await entry.run();

    for (const path of SCREENS) expect(calledWith(path)).toBe(true);
    if ("exactFulfilment" in entry) {
      // the fulfilment is known: its own page is revalidated by exact id
      expect(calledWith(`/orders/o1/fulfillments/${entry.exactFulfilment}`)).toBe(true);
    } else {
      // unknown: the per-fulfilment route pattern is
      expect(calledWith(PER_ID_PATTERN)).toBe(true);
    }
    // a rejection is an error state, never a thrown action
    if (_name === "a rejected call") expect(result.status).toBe("error");
  });
});

describe("createShipmentAction — package weight in grams", () => {
  const packagesForm = (...weights: string[]) => {
    const data = form({ orderId: "o1", fulfillmentRef: "ful-9" });
    weights.forEach((weight, index) => {
      data.append("packageReference", `p${index}`);
      data.append("packageItemRefs", "a");
      data.append("packageWeightGrams", weight);
    });
    return data;
  };
  const open = (...weights: string[]) =>
    createShipmentAction({ status: "idle" }, packagesForm(...weights));

  it.each([
    ["1,000", 1000],
    ["١٬٠٠٠", 1000],
    ["250", 250],
  ])("sends %s as %i grams", async (typed, weightGrams) => {
    shipping.createShipment.mockResolvedValue({ outcome: "ok", data: {} });

    await open(typed);

    expect(shipping.createShipment.mock.calls[0]?.[0]).toMatchObject({
      packages: [{ weightGrams }],
    });
  });

  it.each(["1,5", "١,٥", "10abc", "1.5", "-1", ""])(
    "refuses %j at that row's weight field",
    async (typed) => {
      const result = await open("100", typed);

      expect(result).toMatchObject({ status: "error" });
      expect(result.status === "error" && result.fieldErrors).toEqual({
        "packageWeightGrams-1": ar.formErrors.wholeNumber,
      });
      expect(shipping.createShipment).not.toHaveBeenCalled();
    },
  );

  it("refuses zero at that row's weight field", async () => {
    const result = await open("100", "0");

    expect(result.status === "error" && result.fieldErrors).toEqual({
      "packageWeightGrams-1": ar.formErrors.invalid,
    });
    expect(shipping.createShipment).not.toHaveBeenCalled();
  });
});

it("a malformed submission never reaches the API and revalidates nothing", async () => {
  const result = await retryShipmentAction({ status: "idle" }, form({ orderId: "o1" }));
  expect(result.status).toBe("error");
  expect(shipping.retryShipment).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
});
