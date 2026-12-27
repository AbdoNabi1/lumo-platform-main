import { describe, expect, it } from "vitest";
import { isStaffIdentifier, STAFF_IDENTIFIER_PREFIX } from "../index";

describe("isStaffIdentifier", () => {
  it.each([
    "staff:owner@example.test",
    " STAFF:Owner@Example.Test ",
    "\t\nStAfF:owner@example.test",
    STAFF_IDENTIFIER_PREFIX,
  ])("is true for %j, as the password provider would resolve it", (identifier) => {
    expect(isStaffIdentifier(identifier)).toBe(true);
  });

  it.each([
    "owner@example.test",
    "staff@shop.com",
    "staffx:y@shop.com",
    "a.staff:b@shop.com",
    "staff :owner@example.test",
    "",
  ])("is false for %j", (identifier) => {
    expect(isStaffIdentifier(identifier)).toBe(false);
  });
});
