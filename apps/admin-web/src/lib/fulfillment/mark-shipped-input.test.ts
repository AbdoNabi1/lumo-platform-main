import { beforeEach, describe, expect, it } from "vitest";
import {
  MARK_SHIPPED_FIELD_ORDER,
  MARK_SHIPPED_LIMITS,
  isHttpUrl,
  validateMarkShippedInput,
} from "./mark-shipped-input";

beforeEach(() => {
  expect.hasAssertions();
});

describe("isHttpUrl", () => {
  it("accepts absolute http and https links only", () => {
    expect(isHttpUrl("https://courier.example/track/AB-1")).toBe(true);
    expect(isHttpUrl("http://courier.example")).toBe(true);
    expect(isHttpUrl("HTTPS://courier.example")).toBe(true);
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,<b>x</b>",
    "ftp://courier.example",
    "//courier.example/track",
    "courier.example/track",
    "https://",
    "https:// spaced.example",
    "mailto:a@b.co",
    "",
  ])("rejects %j", (value) => {
    expect(isHttpUrl(value)).toBe(false);
  });
});

describe("validateMarkShippedInput", () => {
  it("trims every field and drops the empty ones (all optional)", () => {
    expect(
      validateMarkShippedInput({
        carrierName: "  Bosta  ",
        trackingNumber: "   ",
        trackingUrl: "",
      }),
    ).toEqual({ ok: true, value: { carrierName: "Bosta" } });
    expect(
      validateMarkShippedInput({ carrierName: "", trackingNumber: "", trackingUrl: "" }),
    ).toEqual({ ok: true, value: {} });
  });

  it("keeps all three when all are given, in the wire's key names", () => {
    expect(
      validateMarkShippedInput({
        carrierName: "Local Courier",
        trackingNumber: " TRK 42 ",
        trackingUrl: " https://courier.example/t/42 ",
      }),
    ).toEqual({
      ok: true,
      value: {
        carrierName: "Local Courier",
        trackingNumber: "TRK 42",
        trackingUrl: "https://courier.example/t/42",
      },
    });
  });

  it("limits are 100 / 100 / 500, counted after trimming, inclusive", () => {
    expect(MARK_SHIPPED_LIMITS).toEqual({
      carrierName: 100,
      trackingNumber: 100,
      trackingUrl: 500,
    });
    expect(
      validateMarkShippedInput({
        carrierName: ` ${"c".repeat(100)} `,
        trackingNumber: "n".repeat(100),
        trackingUrl: `https://x.example/${"u".repeat(500 - "https://x.example/".length)}`,
      }).ok,
    ).toBe(true);
    expect(
      validateMarkShippedInput({
        carrierName: "c".repeat(101),
        trackingNumber: "n".repeat(101),
        trackingUrl: `https://x.example/${"u".repeat(500 - "https://x.example/".length + 1)}`,
      }),
    ).toEqual({
      ok: false,
      errors: { carrierName: "tooLong", trackingNumber: "tooLong", trackingUrl: "tooLong" },
    });
  });

  it("an unsafe or malformed link is refused with its own reason, other fields stay valid", () => {
    expect(
      validateMarkShippedInput({
        carrierName: "Bosta",
        trackingNumber: "1",
        trackingUrl: "javascript:alert(1)",
      }),
    ).toEqual({ ok: false, errors: { trackingUrl: "notHttpUrl" } });
  });

  it("checks the link's length before its shape (a long unsafe link says too long)", () => {
    const result = validateMarkShippedInput({
      carrierName: "",
      trackingNumber: "",
      trackingUrl: `javascript:${"x".repeat(600)}`,
    });
    expect(result).toEqual({ ok: false, errors: { trackingUrl: "tooLong" } });
  });

  it("lists the fields in the order they appear in the dialog (focus goes to the first bad one)", () => {
    expect(MARK_SHIPPED_FIELD_ORDER).toEqual(["carrierName", "trackingNumber", "trackingUrl"]);
  });
});
