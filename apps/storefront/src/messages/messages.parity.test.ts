import { describe, expect, it } from "vitest";
import { ar } from "./ar";
import { en } from "./en";

/** Every dotted path to a string in a dictionary. */
function paths(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") return [prefix];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) =>
    paths(child, prefix === "" ? key : `${prefix}.${key}`),
  );
}

describe("dictionaries", () => {
  it("English and Arabic have exactly the same keys", () => {
    expect.hasAssertions();
    const english = paths(en).sort();
    const arabic = paths(ar).sort();

    expect(arabic.filter((key) => !english.includes(key))).toStrictEqual([]);
    expect(english.filter((key) => !arabic.includes(key))).toStrictEqual([]);
  });

  it("every placeholder in an English thank-you or summary string is in its Arabic twin", () => {
    expect.hasAssertions();
    const placeholders = (text: string): string[] => text.match(/\{[a-z]+\}/gi)?.sort() ?? [];
    const keys = paths(en).filter(
      (key) => key.startsWith("checkout.confirmation.") || key.startsWith("checkout.summary."),
    );
    const get = (dictionary: unknown, key: string): string =>
      key
        .split(".")
        .reduce<unknown>(
          (node, part) => (node as Record<string, unknown>)[part],
          dictionary,
        ) as string;
    for (const key of keys) {
      expect([key, placeholders(get(ar, key))]).toStrictEqual([key, placeholders(get(en, key))]);
    }
  });
});
