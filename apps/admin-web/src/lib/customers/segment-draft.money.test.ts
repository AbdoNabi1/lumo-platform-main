import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as Money from "@/lib/products/money";

// The draft must delegate the string-to-minor conversion to the shared money helper (R1).
const spies = vi.hoisted(() => ({ toMinorUnits: vi.fn() }));
vi.mock("@/lib/products/money", async (importOriginal) => {
  const actual = await importOriginal<typeof Money>();
  spies.toMinorUnits.mockImplementation(actual.toMinorUnits);
  return { ...actual, toMinorUnits: spies.toMinorUnits };
});

const { conditionFromDraft, newDraft } = await import("./segment-draft");
const { toMinorUnits } = await import("@/lib/products/money");

function amount(text: string, currency: string) {
  return conditionFromDraft({ ...newDraft("r1", "amount_spent"), op: "eq", text }, currency);
}

beforeEach(() => {
  expect.hasAssertions();
  spies.toMinorUnits.mockClear();
});

describe("segment-draft money delegates to the shared toMinorUnits (R1)", () => {
  it.each([
    ["EGP", "0.29", 29],
    ["JPY", "29", 29],
    ["KWD", "0.029", 29],
    ["EGP", "١٢٫٣٤", 1234],
  ])("%s %s -> %i minor units, converted by the shared helper", (currency, text, minor) => {
    expect(amount(text, currency)).toMatchObject({
      ok: true,
      condition: { field: "amount_spent", valueMinor: minor },
    });
    expect(spies.toMinorUnits).toHaveBeenCalledTimes(1);
    expect(spies.toMinorUnits.mock.calls[0]?.[1]).toBe(currency);
    expect(toMinorUnits(text, currency)).toBe(minor);
  });

  it("JPY 1.5 is a distinct 'tooManyDecimals' error (checked before delegating)", () => {
    expect(amount("1.5", "JPY")).toEqual({
      ok: false,
      field: "valueMinor",
      error: "tooManyDecimals",
    });
  });

  it("blank is 'required' and letters are 'invalidAmount', without converting", () => {
    expect(amount("  ", "EGP")).toMatchObject({ ok: false, error: "required" });
    expect(amount("abc", "EGP")).toMatchObject({ ok: false, error: "invalidAmount" });
    expect(spies.toMinorUnits).not.toHaveBeenCalled();
  });

  it("a null from the helper (unsafe integer) is 'invalidAmount'", () => {
    expect(amount("99999999999999999999", "EGP")).toEqual({
      ok: false,
      field: "valueMinor",
      error: "invalidAmount",
    });
    expect(spies.toMinorUnits).toHaveBeenCalledTimes(1);
  });
});

describe("a segment amount typed with a decimal comma", () => {
  it.each(["10,50", "١٠,٥٠", "1,2", "1,250,5"])("%s is 'invalidAmount'", (text) => {
    expect(amount(text, "EGP")).toEqual({
      ok: false,
      field: "valueMinor",
      error: "invalidAmount",
    });
  });

  it.each([
    ["1,250.75", 125075],
    ["١٬٢٥٠٫٥", 125050],
    ["۱۲۵۰٫۵", 125050],
  ])("%s is still %i", (text, minor) => {
    expect(amount(text, "EGP")).toMatchObject({ ok: true, condition: { valueMinor: minor } });
  });
});

describe("a segment amount in a 3-decimal currency", () => {
  it.each(["1,250", "1 250", "١٬٢٥٠"])("%s is 'invalidAmount'", (text) => {
    expect(amount(text, "KWD")).toEqual({ ok: false, field: "valueMinor", error: "invalidAmount" });
  });

  it.each([
    ["1250", 1250000],
    ["1,250.500", 1250500],
  ])("%s is still %i", (text, minor) => {
    expect(amount(text, "KWD")).toMatchObject({ ok: true, condition: { valueMinor: minor } });
  });
});

describe.each([
  ["orders_count", "gte", "value"],
  ["last_order_date", "within_last_days", "days"],
] as const)("a segment count typed with a comma (%s)", (field, op, path) => {
  const count = (text: string) => conditionFromDraft({ ...newDraft("r1", field), op, text }, "EGP");

  it.each(["1,5", "١,٥", "1 5"])("%s is not a whole number", (text) => {
    expect(count(text)).toEqual({ ok: false, field: path, error: "wholeNumber" });
  });

  it("1,000 is still a thousand", () => {
    expect(count("1,000")).toMatchObject({ ok: true, condition: { [path]: 1000 } });
  });
});
