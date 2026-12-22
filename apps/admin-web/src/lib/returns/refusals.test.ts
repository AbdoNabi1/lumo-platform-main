import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { ITEM_1, LINE_A, RETURN_ID, WAREHOUSE_ID } from "./test-fixtures";
import { isDefinitiveRefusal, parseRefusalDetails, refusalMessage } from "./refusals";

beforeEach(() => {
  expect.hasAssertions();
});

/** Read-only source parity: the backend's own list of refusal codes, read as text (never imported). */
function backendCodes(): string[] {
  const source = readFileSync(
    path.resolve(__dirname, "../../../../../services/returns/src/domain/errors.ts"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const start = source.indexOf("export const RETURN_REFUSAL_STATUS = {");
  const block = source.slice(start, source.indexOf("} as const;", start));
  return [...block.matchAll(/^ {2}([A-Z_]+): \d{3},$/gm)].map((match) => match[1] ?? "").sort();
}

describe("refusalMessage (code -> one sentence)", () => {
  it("has a sentence in both languages for exactly the codes the backend defines", () => {
    const codes = backendCodes();
    expect(codes.length).toBeGreaterThanOrEqual(15);
    expect(Object.keys(en.returnGuard.codes).sort()).toEqual(codes);
    expect(Object.keys(ar.returnGuard.codes).sort()).toEqual(codes);
    for (const code of codes) {
      const key = code as keyof typeof en.returnGuard.codes;
      expect(refusalMessage(code, en.returnGuard)).toBe(en.returnGuard.codes[key]);
      expect(refusalMessage(code, ar.returnGuard)).toBe(ar.returnGuard.codes[key]);
    }
  });

  it.each([undefined, "BUSINESS_RULE", "toString", "__proto__", ""])(
    "answers the generic sentence for %s",
    (code) => {
      expect(refusalMessage(code, en.returnGuard)).toBe(en.returnGuard.refused);
    },
  );

  it("writes Arabic with no English words and never claims money moved", () => {
    const arabic = [
      ...Object.values(ar.returnGuard.codes),
      ...Object.values(ar.returnGuard).filter((value) => typeof value === "string"),
    ];
    for (const sentence of arabic) expect(sentence).not.toMatch(/[A-Za-z]/);
    expect(en.returnGuard.refundCheckPayments).not.toMatch(/refunded|paid/i);
    expect(ar.returnGuard.refundCheckPayments).not.toMatch(/اترد|اتدفع/);
    expect(en.returnGuard.refundCheckPayments).toContain("Payments");
  });
});

describe("parseRefusalDetails", () => {
  const candidate = {
    itemId: ITEM_1,
    warehouseId: WAREHOUSE_ID,
    warehouseName: null,
    remaining: 2,
  };

  it.each([
    ["RETURN_QUANTITY_EXCEEDED", { lines: [{ orderItemRef: LINE_A, requested: 3, available: 1 }] }],
    ["RESTOCK_LOCATION_REQUIRED", { lines: [{ orderItemRef: LINE_A, candidates: [candidate] }] }],
    ["RETURN_STALE", { currentVersion: 4, currentStatus: "closed" }],
    [
      "RETURN_DECISION_CONFLICT",
      {
        returnId: RETURN_ID,
        stored: [{ orderItemRef: LINE_A, disposition: "discard", itemId: null }],
      },
    ],
    ["RETURN_DECISION_CONFLICT", { returnId: RETURN_ID, stored: null }],
    ["USE_NAMED_ACTION", { fromStatus: "requested", toStatus: "approved", action: "decision" }],
    ["UPDATE_REQUIRED", { requiredUiVersion: "w3b1b3", endpoint: "accept-decision" }],
    ["SHIPMENT_STOCK_PENDING", { fulfilmentIds: ["f-1"] }],
    [
      "RETURN_EVIDENCE_MISSING",
      { missing: [{ kind: "receipt" }, { kind: "inspection", itemRef: LINE_A }] },
    ],
  ])("reads the details of %s", (code, details) => {
    expect(parseRefusalDetails(code, details)).toEqual({ code, ...details });
  });

  it.each([
    ["no details", "RETURN_STALE", undefined],
    ["a wrong type", "RETURN_STALE", { currentVersion: "4", currentStatus: "closed" }],
    ["a half candidate", "RESTOCK_LOCATION_REQUIRED", { lines: [{ orderItemRef: LINE_A }] }],
    ["a line without a number", "RETURN_QUANTITY_EXCEEDED", { lines: [{ orderItemRef: LINE_A }] }],
    ["a code with nothing to parse", "RETURN_LINE_INVALID", { anything: 1 }],
    ["no code", undefined, { currentVersion: 4, currentStatus: "closed" }],
    [
      "an item ref that is not text",
      "RETURN_EVIDENCE_MISSING",
      { missing: [{ kind: "x", itemRef: 1 }] },
    ],
    [
      "a stored disposition nobody defines",
      "RETURN_DECISION_CONFLICT",
      {
        returnId: RETURN_ID,
        stored: [{ orderItemRef: LINE_A, disposition: "burn", itemId: null }],
      },
    ],
  ])("answers nothing for %s", (_name, code, details) => {
    expect(parseRefusalDetails(code, details)).toBeUndefined();
  });
});

describe("isDefinitiveRefusal (may the pending operation be dropped?)", () => {
  it("is definitive for the domain's own 409 and 422", () => {
    expect(isDefinitiveRefusal({ outcome: "conflict", message: "m", code: "RETURN_STALE" })).toBe(
      true,
    );
    expect(isDefinitiveRefusal({ outcome: "invalid", message: "m", fields: [] })).toBe(true);
  });

  it("is not when the answer says nothing about an earlier attempt", () => {
    expect(isDefinitiveRefusal({ outcome: "conflict", message: "m", code: "CONCURRENCY" })).toBe(
      false,
    );
    expect(isDefinitiveRefusal({ outcome: "unauthorized" })).toBe(false);
    expect(isDefinitiveRefusal({ outcome: "forbidden" })).toBe(false);
    expect(isDefinitiveRefusal({ outcome: "not_found" })).toBe(false);
  });
});
