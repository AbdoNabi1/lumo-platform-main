import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { markShippedFormState, markShippedRefusalMessage } from "./mark-shipped-errors";

beforeEach(() => {
  expect.hasAssertions();
});

const CODES = [
  ["SHIPMENT_PROVIDER_UNAVAILABLE", "errorProviderUnavailable"],
  ["CARRIER_MANAGED", "errorCarrierManaged"],
  ["ALREADY_SHIPPED", "errorAlreadyShipped"],
  ["FULFILLMENT_NOT_SHIPPABLE", "errorNotShippable"],
  ["PAYMENT_REFUNDED", "errorPaymentRefunded"],
  ["ORDER_NOT_OPEN", "errorOrderNotOpen"],
] as const;

describe.each([
  ["en", en],
  ["ar", ar],
] as const)("markShippedRefusalMessage (%s)", (_name, dictionary: Dictionary) => {
  it.each(CODES)("%s -> its own sentence, never the server's text", (code, key) => {
    const message = markShippedRefusalMessage(code, dictionary.fulfillmentLifecycle);
    expect(message).toBe(dictionary.fulfillmentLifecycle[key]);
    expect(message?.length).toBeGreaterThan(0);
  });

  it("the six sentences are all different", () => {
    const sentences = CODES.map(([, key]) => dictionary.fulfillmentLifecycle[key]);
    expect(new Set(sentences).size).toBe(6);
  });

  it("an unknown or missing code has no specific sentence", () => {
    expect(markShippedRefusalMessage("SOMETHING_NEW", dictionary.fulfillmentLifecycle)).toBeNull();
    expect(markShippedRefusalMessage(undefined, dictionary.fulfillmentLifecycle)).toBeNull();
    expect(markShippedRefusalMessage("constructor", dictionary.fulfillmentLifecycle)).toBeNull();
    expect(markShippedRefusalMessage("__proto__", dictionary.fulfillmentLifecycle)).toBeNull();
  });
});

describe("markShippedFormState", () => {
  it("ok is success", () => {
    expect(markShippedFormState({ outcome: "ok", data: {} }, en)).toEqual({ status: "success" });
  });

  it.each(CODES)("a 409 %s becomes the honest sentence (en)", (code, key) => {
    expect(
      markShippedFormState({ outcome: "conflict", message: "RAW SERVER TEXT", code }, en),
    ).toEqual({ status: "error", message: en.fulfillmentLifecycle[key], fieldErrors: {} });
  });

  it("a 409 with an unknown code falls back to the generic conflict sentence, not the raw text", () => {
    const state = markShippedFormState(
      { outcome: "conflict", message: "RAW SERVER TEXT", code: "NEW_CODE" },
      ar,
    );
    expect(state).toEqual({ status: "error", message: ar.formErrors.conflict, fieldErrors: {} });
  });

  it("a 409 without any code falls back to the generic conflict sentence", () => {
    expect(markShippedFormState({ outcome: "conflict", message: "RAW" }, en)).toEqual({
      status: "error",
      message: en.formErrors.conflict,
      fieldErrors: {},
    });
  });

  it("an old API's 404 is an explicit not-available error, never success", () => {
    const state = markShippedFormState({ outcome: "not_found" }, en);
    expect(state).toEqual({
      status: "error",
      message: en.fulfillmentLifecycle.errorNotAvailable,
      fieldErrors: {},
    });
  });

  it("401 / 403 / network+5xx use the shared sentences", () => {
    expect(markShippedFormState({ outcome: "unauthorized" }, en)).toMatchObject({
      status: "error",
      message: en.formErrors.unauthorized,
    });
    expect(markShippedFormState({ outcome: "forbidden" }, en)).toMatchObject({
      status: "error",
      message: en.formErrors.forbidden,
    });
    expect(markShippedFormState({ outcome: "error", message: "boom", status: 503 }, en)).toEqual({
      status: "error",
      message: en.formErrors.unexpected,
      fieldErrors: {},
    });
  });

  it("a 422 marks the named fields with the generic sentence and shows no server text", () => {
    const state = markShippedFormState(
      {
        outcome: "invalid",
        message: "Validation failed",
        fields: [
          { field: "trackingUrl", message: "RAW URL" },
          { field: "somethingElse", message: "RAW X" },
        ],
      },
      en,
    );
    expect(state).toEqual({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { trackingUrl: en.formErrors.invalid },
    });
  });
});
