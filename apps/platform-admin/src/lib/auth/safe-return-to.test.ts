import { beforeEach, expect, it } from "vitest";
import { safeReturnTo } from "./safe-return-to";
beforeEach(() => expect.hasAssertions());
it.each([undefined, "https://evil.example", "//evil.example", "/\\evil.example", "\\evil.example"])(
  "rejects unsafe return %s",
  (url) => {
    expect(safeReturnTo(url, "https://platform.example")).toBe("/");
  },
);
it("keeps a safe local path and query", () =>
  expect(safeReturnTo("/orders?q=a", "https://platform.example")).toBe("/orders?q=a"));
