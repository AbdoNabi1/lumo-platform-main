import { beforeEach, describe, expect, it } from "vitest";
import type { MutationResult } from "@/lib/api/client";
import {
  classifyStockWrite,
  MAX_STOCK_BATCH,
  provesNoStockEffect,
  validateStockBatch,
} from "./stock-batch";

beforeEach(() => {
  expect.hasAssertions();
});

function adjustEntry(n: number, body: Record<string, unknown> = {}) {
  return {
    opKey: `op-${n}`,
    request: {
      endpoint: "adjust",
      body: { productId: `p${n}`, variantId: `v${n}`, warehouseId: "w1", available: 5, ...body },
    },
  };
}

function receiveEntry(n: number, body: Record<string, unknown> = {}) {
  return {
    opKey: `op-r${n}`,
    request: {
      endpoint: "receive",
      body: { productId: `p${n}`, variantId: `v${n}`, warehouseId: "w1", quantity: 3, ...body },
    },
  };
}

const refusal = (raw: unknown) => {
  const result = validateStockBatch(raw);
  expect(result.ok).toBe(false);
  return result;
};

describe("validateStockBatch", () => {
  it("accepts ≤100 entries with distinct opKeys and targets", () => {
    const entries = Array.from({ length: MAX_STOCK_BATCH }, (_, index) => adjustEntry(index));
    const result = validateStockBatch({ entries });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.entries).toHaveLength(MAX_STOCK_BATCH);

    for (const body of [
      { onHand: 0, available: undefined },
      { available: 0 },
      { delta: -2, available: undefined },
      { delta: 0, available: undefined },
      { available: 7, reason: "damaged", note: "x".repeat(200) },
    ]) {
      expect(validateStockBatch({ entries: [adjustEntry(1, body)] }).ok).toBe(true);
    }
    expect(validateStockBatch({ entries: [receiveEntry(1, { reason: "received" })] }).ok).toBe(
      true,
    );
  });

  it("rejects 101, duplicate opKey, duplicate target, two modes, no mode, fraction, negative absolute, invalid reason, 201-char note", () => {
    const tooMany = Array.from({ length: MAX_STOCK_BATCH + 1 }, (_, index) => adjustEntry(index));
    refusal({ entries: tooMany });
    refusal({ entries: [adjustEntry(1), { ...adjustEntry(2), opKey: "op-1" }] });
    refusal({ entries: [adjustEntry(1), { ...adjustEntry(1), opKey: "op-other" }] });
    refusal({ entries: [adjustEntry(1, { onHand: 5 })] });
    refusal({ entries: [adjustEntry(1, { available: undefined })] });
    refusal({ entries: [adjustEntry(1, { available: 2.5 })] });
    refusal({ entries: [adjustEntry(1, { delta: 1.5, available: undefined })] });
    refusal({ entries: [adjustEntry(1, { available: -1 })] });
    refusal({ entries: [adjustEntry(1, { onHand: -1, available: undefined })] });
    refusal({ entries: [adjustEntry(1, { reason: "restock" })] });
    refusal({ entries: [adjustEntry(1, { note: "x".repeat(201) })] });
    refusal({ entries: [adjustEntry(1, { note: 5 })] });
  });

  it("enforces STOCK_QUANTITY_MAX and the receive quantity rules", () => {
    expect(validateStockBatch({ entries: [adjustEntry(1, { available: 2_147_483_647 })] }).ok).toBe(
      true,
    );
    refusal({ entries: [adjustEntry(1, { available: 2_147_483_648 })] });
    refusal({ entries: [adjustEntry(1, { delta: 2_147_483_648, available: undefined })] });
    refusal({ entries: [adjustEntry(1, { delta: -2_147_483_648, available: undefined })] });
    refusal({ entries: [adjustEntry(1, { available: Number.NaN })] });
    refusal({ entries: [adjustEntry(1, { available: "5" })] });
    refusal({ entries: [receiveEntry(1, { quantity: 0 })] });
    refusal({ entries: [receiveEntry(1, { quantity: -2 })] });
    refusal({ entries: [receiveEntry(1, { quantity: 1.5 })] });
    refusal({ entries: [receiveEntry(1, { quantity: 2_147_483_648 })] });
    refusal({ entries: [receiveEntry(1, { available: 3 })] });
    refusal({ entries: [receiveEntry(1, { delta: 3 })] });
  });

  it("rejects null, array and non-object input, a missing entries array and an empty batch", () => {
    for (const raw of [null, undefined, [], "x", 5, { entries: "no" }, { entries: null }, {}]) {
      refusal(raw);
    }
    refusal({ entries: [] });
    for (const entry of [null, [], "x", 3]) refusal({ entries: [entry] });
  });

  it("rejects missing or non-string identifiers and opKey", () => {
    refusal({ entries: [{ ...adjustEntry(1), opKey: "" }] });
    refusal({ entries: [{ ...adjustEntry(1), opKey: 5 }] });
    refusal({ entries: [{ request: adjustEntry(1).request }] });
    refusal({ entries: [{ opKey: "op-1" }] });
    refusal({ entries: [{ opKey: "op-1", request: null }] });
    refusal({ entries: [{ opKey: "op-1", request: { endpoint: "adjust" } }] });
    for (const key of ["productId", "variantId", "warehouseId"]) {
      refusal({ entries: [adjustEntry(1, { [key]: undefined })] });
      refusal({ entries: [adjustEntry(1, { [key]: "" })] });
      refusal({ entries: [adjustEntry(1, { [key]: 7 })] });
      refusal({ entries: [receiveEntry(1, { [key]: undefined })] });
    }
  });

  it("rejects an unknown endpoint", () => {
    for (const endpoint of ["transfer", "reserve", "", "ADJUST", 5, undefined]) {
      refusal({ entries: [{ opKey: "op-1", request: { ...adjustEntry(1).request, endpoint } }] });
    }
  });

  it("rejects extra target-authority fields and any unknown field, never stripping them", () => {
    for (const extra of [
      { tenantId: "tenant-a" },
      { actorId: "staff-1" },
      { productHasSingleVariant: true },
      { mode: "available" },
      { unknown: 1 },
    ]) {
      const raw = { entries: [adjustEntry(1, extra)] };
      refusal(raw);
      refusal({ entries: [receiveEntry(1, extra)] });
    }
    refusal({ entries: [{ ...adjustEntry(1), tenantId: "tenant-a" }] });
    refusal({ entries: [{ ...adjustEntry(1), actorId: "staff-1" }] });
    refusal({
      entries: [{ opKey: "op-1", request: { ...adjustEntry(1).request, tenantId: "tenant-a" } }],
    });
    refusal({ entries: [adjustEntry(1)], tenantId: "tenant-a" });
    // the input is not mutated: an accepted value is the very object that was posted
    const raw = { entries: [adjustEntry(1)] };
    const result = validateStockBatch(raw);
    expect(result.ok && result.value === (raw as unknown)).toBe(true);
  });
});

describe("classifyStockWrite", () => {
  const ok: MutationResult<unknown> = { outcome: "ok", data: {} };

  it("ok → saved", () => {
    expect(classifyStockWrite(ok)).toBe("saved");
  });

  it("422, 403, 404, 401 → refused", () => {
    for (const result of [
      { outcome: "invalid", message: "bad", fields: [] },
      { outcome: "forbidden" },
      { outcome: "not_found" },
      { outcome: "unauthorized" },
    ] satisfies MutationResult<unknown>[]) {
      expect(classifyStockWrite(result)).toBe("refused");
    }
  });

  it("409 BUSINESS_RULE and CONCURRENCY → refused", () => {
    expect(classifyStockWrite({ outcome: "conflict", message: "m", code: "BUSINESS_RULE" })).toBe(
      "refused",
    );
    expect(classifyStockWrite({ outcome: "conflict", message: "m", code: "CONCURRENCY" })).toBe(
      "refused",
    );
  });

  it("409 CONFLICT or no code → unknown", () => {
    expect(classifyStockWrite({ outcome: "conflict", message: "m", code: "CONFLICT" })).toBe(
      "unknown",
    );
    expect(classifyStockWrite({ outcome: "conflict", message: "m" })).toBe("unknown");
    expect(classifyStockWrite({ outcome: "conflict", message: "m", code: "SOMETHING_NEW" })).toBe(
      "unknown",
    );
  });

  it("network, timeout, 5xx, malformed success → unknown", () => {
    expect(classifyStockWrite({ outcome: "error", message: "fetch failed" })).toBe("unknown");
    expect(classifyStockWrite({ outcome: "error", message: "timeout" })).toBe("unknown");
    expect(classifyStockWrite({ outcome: "error", message: "x", status: 503 })).toBe("unknown");
    expect(
      classifyStockWrite({
        outcome: "error",
        message: "Admin API returned an unexpected response shape",
      }),
    ).toBe("unknown");
  });

  it("message text never decides", () => {
    expect(
      classifyStockWrite({ outcome: "conflict", message: "Cannot adjust on-hand below reserved" }),
    ).toBe("unknown");
    expect(
      classifyStockWrite({ outcome: "conflict", message: "in flight", code: "BUSINESS_RULE" }),
    ).toBe("refused");
    expect(classifyStockWrite({ outcome: "error", message: "saved successfully" })).toBe("unknown");
    expect(classifyStockWrite({ outcome: "invalid", message: "ok", fields: [] })).toBe("refused");
  });
});

describe("provesNoStockEffect", () => {
  it("only a stock-execution refusal proves an earlier same-key attempt did nothing", () => {
    expect(provesNoStockEffect({ outcome: "not_found" })).toBe(true);
    expect(provesNoStockEffect({ outcome: "conflict", message: "m", code: "BUSINESS_RULE" })).toBe(
      true,
    );
    expect(provesNoStockEffect({ outcome: "conflict", message: "m", code: "CONCURRENCY" })).toBe(
      true,
    );
    for (const result of [
      { outcome: "unauthorized" },
      { outcome: "forbidden" },
      { outcome: "invalid", message: "m", fields: [] },
      { outcome: "conflict", message: "m", code: "CONFLICT" },
      { outcome: "error", message: "m" },
      { outcome: "ok", data: {} },
    ] satisfies MutationResult<unknown>[]) {
      expect(provesNoStockEffect(result)).toBe(false);
    }
  });
});
