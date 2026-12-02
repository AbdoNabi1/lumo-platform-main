import { beforeEach, describe, expect, it } from "vitest";
import type { ProductStatusValue } from "@/lib/api/products";
import {
  asProductStatus,
  bulkTransition,
  canRunBulkTarget,
  MAX_BULK_PRODUCTS,
  productBulkPermissionsFor,
  validateBulkInput,
  type BulkProductTarget,
  type BulkTransition,
} from "./bulk-status";

beforeEach(() => {
  expect.hasAssertions();
});

/** The R17 matrix, all five sources × three targets, written out cell by cell. */
const MATRIX: readonly (readonly [ProductStatusValue, BulkProductTarget, BulkTransition])[] = [
  ["draft", "active", "publish"],
  ["draft", "draft", "noop"],
  ["draft", "archived", "archive"],
  ["published", "active", "noop"],
  ["published", "draft", "unpublish"],
  ["published", "archived", "archive"],
  ["unlisted", "active", "publish"],
  ["unlisted", "draft", "unpublish"],
  ["unlisted", "archived", "archive"],
  ["scheduled", "active", "publish"],
  ["scheduled", "draft", "unsupported"],
  ["scheduled", "archived", "archive"],
  ["archived", "active", "unsupported"],
  ["archived", "draft", "unsupported"],
  ["archived", "archived", "noop"],
];

describe("bulkTransition matches the 5×3 matrix cell by cell", () => {
  it("covers every source and target exactly once", () => {
    expect(MATRIX).toHaveLength(15);
    expect(new Set(MATRIX.map(([from, to]) => `${from}>${to}`)).size).toBe(15);
  });

  it.each(MATRIX)("%s → %s is %s", (from, to, expected) => {
    expect(bulkTransition(from, to)).toBe(expected);
  });
});

describe("validateBulkInput", () => {
  it("dedupes before the cap of 50; 51 distinct → invalid", () => {
    const fifty = Array.from({ length: MAX_BULK_PRODUCTS }, (_, index) => `p${index}`);
    const doubled = validateBulkInput({ target: "draft", ids: [...fifty, ...fifty] });
    expect(doubled).toEqual({ ok: true, value: { target: "draft", ids: fifty } });

    const fiftyOne = [...fifty, "p50"];
    expect(validateBulkInput({ target: "draft", ids: fiftyOne }).ok).toBe(false);
  });

  it("keeps the first-seen order of the ids", () => {
    expect(validateBulkInput({ target: "archived", ids: ["b", "a", "b", "c"] })).toEqual({
      ok: true,
      value: { target: "archived", ids: ["b", "a", "c"] },
    });
  });

  it("invalid target, empty, non-string and blank ids → invalid", () => {
    const rejected = [
      { target: "published", ids: ["a"] },
      { target: "restore", ids: ["a"] },
      { ids: ["a"] },
      { target: "draft", ids: [] },
      { target: "draft" },
      { target: "draft", ids: "a" },
      { target: "draft", ids: ["a", 7] },
      { target: "draft", ids: ["a", null] },
      { target: "draft", ids: ["a", "  "] },
      { target: "draft", ids: ["a", ""] },
      { target: "draft", ids: ["a"], tenantId: "t" },
      null,
      undefined,
      "draft",
      ["a"],
      42,
    ];
    for (const input of rejected) {
      expect(validateBulkInput(input).ok, JSON.stringify(input)).toBe(false);
    }
  });
});

describe("productBulkPermissionsFor", () => {
  it("admin and operator may publish and archive; viewer and unknown roles may not", () => {
    expect(productBulkPermissionsFor("admin")).toEqual({ canPublish: true, canArchive: true });
    expect(productBulkPermissionsFor("operator")).toEqual({ canPublish: true, canArchive: true });
    for (const role of ["viewer", "owner", "", undefined]) {
      expect(productBulkPermissionsFor(role)).toEqual({ canPublish: false, canArchive: false });
    }
  });

  it("Set as active / draft need publish, Archive needs update", () => {
    expect(canRunBulkTarget({ canPublish: true, canArchive: false }, "active")).toBe(true);
    expect(canRunBulkTarget({ canPublish: true, canArchive: false }, "draft")).toBe(true);
    expect(canRunBulkTarget({ canPublish: true, canArchive: false }, "archived")).toBe(false);
    expect(canRunBulkTarget({ canPublish: false, canArchive: true }, "archived")).toBe(true);
    expect(canRunBulkTarget({ canPublish: false, canArchive: true }, "active")).toBe(false);
  });
});

describe("asProductStatus", () => {
  it("accepts the five statuses and nothing else", () => {
    for (const status of ["draft", "scheduled", "published", "unlisted", "archived"]) {
      expect(asProductStatus(status)).toBe(status);
    }
    expect(asProductStatus("deleted")).toBeUndefined();
    expect(asProductStatus("")).toBeUndefined();
  });
});
