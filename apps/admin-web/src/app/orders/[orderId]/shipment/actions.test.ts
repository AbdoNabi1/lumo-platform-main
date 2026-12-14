import { beforeEach, expect, it, vi } from "vitest";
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
const { advanceShipmentAction } = actions;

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
