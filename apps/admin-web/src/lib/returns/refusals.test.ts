import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { ITEM_1, LINE_A, RETURN_ID, WAREHOUSE_ID } from "./test-fixtures";
import type { ReturnOperation } from "./pending-operation";
import { parseRefusalDetails, refusalMessage, settlementOf } from "./refusals";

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

  it("says in one Egyptian phrase that nothing changed, wherever English does", () => {
    const flat = (guard: typeof en.returnGuard | typeof ar.returnGuard) =>
      [
        ...Object.entries(guard).filter((e): e is [string, string] => typeof e[1] === "string"),
        ...Object.entries(guard.codes),
      ] as const;
    const arabic = new Map(flat(ar.returnGuard));
    const unchanged = flat(en.returnGuard).filter(([, text]) => /nothing was changed/i.test(text));
    expect(unchanged.length).toBeGreaterThan(10);
    for (const [key] of unchanged) {
      expect([key, arabic.get(key)]).toEqual([key, expect.stringContaining("مفيش حاجة اتغيّرت")]);
    }
    for (const [, text] of arabic) expect(text).not.toContain("ماتغيّرش حاجة");
  });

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
    ["RETURN_SUBMISSION_CONFLICT", { returnId: RETURN_ID }],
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

/**
 * F5 — what each answer does to a pending operation: `clear` = judged after the replay check, so an earlier attempt
 * committed nothing; `clear_if_new` = can be answered before it; everything else keeps the key.
 */
const SETTLEMENT: Record<ReturnOperation, { clear: string[]; ifNew: string[] }> = {
  create: {
    clear: ["RETURN_QUANTITY_EXCEEDED", "RETURN_ORDER_NOT_SHIPPED", "RETURN_REVIEW_REQUIRED"],
    ifNew: ["RETURN_LINE_INVALID", "VALIDATION"],
  },
  "accept-decision": {
    clear: [
      "RETURN_DECISION_CONFLICT",
      "RETURN_STALE",
      "BUSINESS_RULE",
      "RETURN_REVIEW_REQUIRED",
      "RETURN_EVIDENCE_MISSING",
      "RESTOCK_LOCATION_REQUIRED",
      "RESTOCK_REVIEW_REQUIRED",
      "RESTOCK_UNAVAILABLE",
      "SHIPMENT_STOCK_PENDING",
    ],
    ifNew: ["VALIDATION"],
  },
  decision: { clear: ["BUSINESS_RULE"], ifNew: ["VALIDATION"] },
  rma: { clear: ["BUSINESS_RULE"], ifNew: ["VALIDATION"] },
  "mark-received": { clear: ["BUSINESS_RULE", "RETURN_STALE"], ifNew: ["VALIDATION"] },
  inspection: {
    clear: [
      "BUSINESS_RULE",
      "RETURN_STALE",
      "RETURN_INSPECTION_CONFLICT",
      "RETURN_REVIEW_REQUIRED",
    ],
    ifNew: ["VALIDATION"],
  },
  "reject-items": { clear: ["BUSINESS_RULE", "RETURN_STALE"], ifNew: ["VALIDATION"] },
  close: { clear: ["BUSINESS_RULE", "USE_NAMED_ACTION"], ifNew: ["VALIDATION"] },
  resolution: { clear: ["BUSINESS_RULE"], ifNew: ["VALIDATION"] },
};

describe("settlementOf (may the pending operation be dropped?)", () => {
  const operations = Object.keys(SETTLEMENT) as ReturnOperation[];
  const every = () => [
    ...backendCodes(),
    "VALIDATION",
    "BUSINESS_RULE",
    "CONCURRENCY",
    "CONFLICT",
    "NOT_FOUND",
    "SOMETHING_NEW",
    "toString",
  ];

  it.each(operations)("decides every code for %s, and keeps on any it does not list", (op) => {
    const { clear, ifNew } = SETTLEMENT[op];
    for (const code of every()) {
      const expected = clear.includes(code)
        ? "clear"
        : ifNew.includes(code)
          ? "clear_if_new"
          : "keep";
      for (const outcome of ["conflict", "invalid"] as const) {
        expect([code, settlementOf(op, { outcome, message: "m", code })]).toEqual([code, expected]);
      }
    }
  });

  it.each(operations)("keeps %s on an unreadable body and on 401, 403 and 404", (op) => {
    expect(settlementOf(op, { outcome: "invalid", message: "m", fields: [] })).toBe("keep");
    expect(settlementOf(op, { outcome: "conflict", message: "m" })).toBe("keep");
    for (const outcome of ["unauthorized", "forbidden", "not_found"] as const) {
      expect(settlementOf(op, { outcome })).toBe("keep");
    }
  });
});
