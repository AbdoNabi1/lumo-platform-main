import { beforeEach, describe, expect, it } from "vitest";
import { LETTERED_MERCHANT_ID } from "../testing/merchant-fixtures";
import { decodeMerchantCursor, encodeMerchantCursor, isTenantUuid } from "./merchant-cursor";

beforeEach(() => {
  expect.hasAssertions();
});

const ID = "00000000-0000-4000-8000-000000000001";

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

describe("merchant cursor codec", () => {
  it("round-trips a cursor at millisecond precision (U5)", () => {
    const cursor = { createdAt: new Date("2026-01-02T03:04:05.006Z"), id: ID };
    const decoded = decodeMerchantCursor(encodeMerchantCursor(cursor));
    expect(decoded).toEqual(cursor);
  });

  it("encodes as unpadded base64url", () => {
    const raw = encodeMerchantCursor({ createdAt: new Date("2026-01-02T03:04:05.006Z"), id: ID });
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("lower-cases the id on decode (the fixture really has letters)", () => {
    const upper = LETTERED_MERCHANT_ID.toUpperCase();
    expect(upper).not.toBe(LETTERED_MERCHANT_ID);
    const decoded = decodeMerchantCursor(b64(["2026-01-01T00:00:00.000Z", upper]));
    expect(decoded).toEqual({
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      id: LETTERED_MERCHANT_ID,
    });
  });

  it("re-encodes a decoded upper-case cursor to the lower-case spelling", () => {
    const decoded = decodeMerchantCursor(
      b64(["2026-01-01T00:00:00.000Z", LETTERED_MERCHANT_ID.toUpperCase()]),
    );
    if (decoded === null) throw new Error("fixture cursor must decode");
    expect(encodeMerchantCursor(decoded)).toBe(
      b64(["2026-01-01T00:00:00.000Z", LETTERED_MERCHANT_ID]),
    );
  });

  it.each([
    ["empty", ""],
    ["not base64url json", "abc"],
    ["standard base64 characters", "a+b/c="],
    ["empty array", b64([])],
    ["bad date", b64(["not-a-date", ID])],
    ["impossible date", b64(["2026-13-40T00:00:00.000Z", ID])],
    ["non-canonical date", b64(["2026-01-01", ID])],
    ["bad id", b64(["2026-01-01T00:00:00.000Z", "not-a-uuid"])],
    ["object", b64({})],
    ["wrong arity", b64(["2026-01-01T00:00:00.000Z", ID, "extra"])],
    ["non-string members", b64([1, 2])],
  ])("rejects %s (U4)", (_label, raw) => {
    expect(decodeMerchantCursor(raw)).toBeNull();
  });
});

describe("isTenantUuid", () => {
  it("accepts UUID shapes in either case and refuses everything else", () => {
    expect(isTenantUuid(ID)).toBe(true);
    expect(isTenantUuid(ID.toUpperCase())).toBe(true);
    expect(LETTERED_MERCHANT_ID.toUpperCase()).not.toBe(LETTERED_MERCHANT_ID);
    expect(isTenantUuid(LETTERED_MERCHANT_ID)).toBe(true);
    expect(isTenantUuid(LETTERED_MERCHANT_ID.toUpperCase())).toBe(true);
    expect(isTenantUuid(`${LETTERED_MERCHANT_ID.slice(0, -1)}g`)).toBe(false);
    expect(isTenantUuid("tenant-local")).toBe(false);
    expect(isTenantUuid("platform")).toBe(false);
    expect(isTenantUuid(`${ID} `)).toBe(false);
    expect(isTenantUuid("")).toBe(false);
  });
});
