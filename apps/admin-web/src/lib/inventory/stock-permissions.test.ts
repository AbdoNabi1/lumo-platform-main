import { beforeEach, describe, expect, it } from "vitest";
import { NO_STOCK_ACTIONS, stockActionPermissionsFor } from "./stock-permissions";

beforeEach(() => {
  expect.hasAssertions();
});

describe("stockActionPermissionsFor", () => {
  it("admin and operator → all true", () => {
    for (const role of ["admin", "operator"]) {
      expect(stockActionPermissionsFor(role)).toEqual({
        canAdjust: true,
        canReceive: true,
        canManageLocations: true,
        canReserve: true,
      });
    }
  });

  it("viewer, undefined and an unknown role → all false", () => {
    for (const role of ["viewer", undefined, "owner", "", "ADMIN", "platform-admin"]) {
      expect(stockActionPermissionsFor(role)).toEqual(NO_STOCK_ACTIONS);
    }
    expect(Object.values(NO_STOCK_ACTIONS).every((value) => value === false)).toBe(true);
  });
});
