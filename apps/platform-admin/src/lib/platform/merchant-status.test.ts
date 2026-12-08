// @vitest-environment node
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { isMerchantStatus, MERCHANT_STATUSES, merchantStatusLabel } from "./merchant-status";

beforeEach(() => {
  expect.hasAssertions();
});

describe("merchant statuses", () => {
  it("lists the three stored statuses in display order", () => {
    expect([...MERCHANT_STATUSES]).toEqual(["active", "suspended", "cancelled"]);
  });

  it("recognises only the three statuses", () => {
    for (const status of MERCHANT_STATUSES) expect(isMerchantStatus(status)).toBe(true);
    for (const other of ["", "ACTIVE", "deleted", undefined, null, 1, ["active"]]) {
      expect(isMerchantStatus(other)).toBe(false);
    }
  });

  it("has a label for every status in both locales, and Arabic is translated", () => {
    for (const status of MERCHANT_STATUSES) {
      const english = merchantStatusLabel(en, status);
      const arabic = merchantStatusLabel(ar, status);
      expect(english.length).toBeGreaterThan(0);
      expect(arabic.length).toBeGreaterThan(0);
      expect(arabic).not.toBe(english);
    }
    expect(merchantStatusLabel(en, "suspended")).toBe(en.merchants.status.suspended);
  });

  it("is client-safe: it never imports the API layer (client boundary)", () => {
    const source = readFileSync(new URL("./merchant-status.ts", import.meta.url), "utf8");
    const importLines = source.split("\n").filter((line) => /^\s*(import|export)\b/.test(line));
    expect(importLines.length).toBeGreaterThan(0);
    expect(importLines.join("\n")).not.toMatch(/@\/lib\/api|next\/headers|server-only/);
  });
});
