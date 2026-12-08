import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatNumber, formatUtcDate, formatUtcDateTime } from "./format";

beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("formatNumber", () => {
  it("uses Latin digits and a comma separator in English", () => {
    expect(formatNumber("en", 12345)).toBe("12,345");
  });

  it("follows the Arabic locale's own digits and separators (whatever this ICU build ships)", () => {
    // Some ICU builds default `ar` to Arabic-Indic digits, others to Latin, so this only pins the
    // portable facts: the output is what the locale itself yields, in five digits with one grouping
    // separator. It cannot tell `ar` from `en` on a Latin-digit ICU; the spy test below does that.
    const arabic = formatNumber("ar", 12345);
    expect(arabic).toBe(new Intl.NumberFormat("ar").format(12345));
    expect(arabic).toMatch(/^[\d\u0660-\u0669]{2}[^\d\u0660-\u0669][\d\u0660-\u0669]{3}$/);
  });

  it.each(["en", "ar"] as const)(
    "constructs Intl.NumberFormat with the requested locale (%s) and formats the number",
    (locale) => {
      const format = vi.fn(() => "formatted");
      const construct = vi.fn();
      vi.spyOn(Intl, "NumberFormat").mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        construct(...args);
        return { format } as unknown as Intl.NumberFormat;
      } as unknown as typeof Intl.NumberFormat);

      expect(formatNumber(locale, 12345)).toBe("formatted");
      expect(construct).toHaveBeenCalledTimes(1);
      expect(construct.mock.calls[0]![0]).toBe(locale);
      expect(format).toHaveBeenCalledTimes(1);
      expect(format).toHaveBeenCalledWith(12345);
    },
  );

  it("formats zero as a real zero (a number, not a placeholder)", () => {
    expect(formatNumber("en", 0)).toBe("0");
  });
});

describe("formatUtcDate", () => {
  it("renders the UTC calendar day, not the host's", () => {
    expect(formatUtcDate("en", "2026-12-07T23:30:00.000Z")).toBe("Dec 7, 2026");
    expect(formatUtcDate("en", "2026-12-08T00:30:00.000Z")).toBe("Dec 8, 2026");
  });

  it("passes an unparseable value through unchanged", () => {
    expect(formatUtcDate("en", "not a date")).toBe("not a date");
  });
});

describe("formatUtcDateTime", () => {
  it("shows the UTC time and ends with the UTC suffix (never shifted by the host zone)", () => {
    const out = formatUtcDateTime("en", "2026-12-07T23:30:00.000Z");
    expect(out.endsWith("UTC")).toBe(true);
    expect(out).toContain("11:30");
    expect(out).toContain("PM");
    expect(out).toContain("Dec 7, 2026");
  });

  it("also ends with the UTC suffix in Arabic", () => {
    expect(formatUtcDateTime("ar", "2026-12-07T23:30:00.000Z").endsWith("UTC")).toBe(true);
  });

  it("passes an unparseable value through unchanged", () => {
    expect(formatUtcDateTime("en", "")).toBe("");
    expect(formatUtcDateTime("ar", "garbage")).toBe("garbage");
  });
});
