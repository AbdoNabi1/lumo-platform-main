import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@platform/utils";
import type { Principal } from "@platform/contracts";
import { refundRecordsFor, refundTotalsFor } from "./order-refund-facts";

beforeEach(() => {
  expect.hasAssertions();
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const principal = { id: "s", kind: "staff", roles: ["admin"], tenantId: "t-1" } as Principal;
const adminWith = (orders: Record<string, unknown>) => ({ orders }) as never;

describe("refundTotalsFor", () => {
  it("a successful read with no rows is a legitimate zero (the order is absent from the map)", async () => {
    const read = await refundTotalsFor(
      adminWith({ refundTotalsOf: vi.fn().mockResolvedValue({ status: 200, body: new Map() }) }),
      principal,
      "t-1",
      ["o-1"],
    );
    expect(read).toEqual({ ok: true, byOrder: new Map() });
  });

  it("no order ids needs no read", async () => {
    const refundTotalsOf = vi.fn();
    expect(await refundTotalsFor(adminWith({ refundTotalsOf }), principal, "t-1", [])).toEqual({
      ok: true,
      byOrder: new Map(),
    });
    expect(refundTotalsOf).not.toHaveBeenCalled();
  });

  it("maps a rejection to a generic 503 with no cause text", async () => {
    const read = await refundTotalsFor(
      adminWith({ refundTotalsOf: vi.fn().mockRejectedValue(new Error("db password hunter2")) }),
      principal,
      "t-1",
      ["o-1"],
    );
    expect(!read.ok && read.response.status).toBe(503);
    expect(JSON.stringify(!read.ok && read.response.body)).not.toContain("hunter2");
  });

  it("maps a non-200 (or a non-map body) to 503, but passes authorization/not-found through", async () => {
    const answer = (response: unknown) =>
      refundTotalsFor(
        adminWith({ refundTotalsOf: vi.fn().mockResolvedValue(response) }),
        principal,
        "t-1",
        ["o-1"],
      );
    const status = async (response: unknown) => {
      const read = await answer(response);
      return read.ok ? 200 : read.response.status;
    };
    expect(await status({ status: 500, body: { message: "boom" } })).toBe(503);
    expect(await status({ status: 422, body: {} })).toBe(503);
    expect(await status({ status: 200, body: [] })).toBe(503);
    expect(await status({ status: 403, body: { message: "no" } })).toBe(403);
    expect(await status({ status: 404, body: { message: "no" } })).toBe(404);
  });
});

describe("refundRecordsFor", () => {
  it("returns the records of a 200", async () => {
    const records = [{ id: "r-1", amountMinor: 5 }];
    const read = await refundRecordsFor(
      adminWith({ orderRefunds: vi.fn().mockResolvedValue({ status: 200, body: records }) }),
      principal,
      "t-1",
      "o-1",
    );
    expect(read).toEqual({ ok: true, records });
  });

  it("maps a rejection and a non-200 to 503", async () => {
    const rejected = await refundRecordsFor(
      adminWith({ orderRefunds: vi.fn().mockRejectedValue(new Error("down")) }),
      principal,
      "t-1",
      "o-1",
    );
    const refused = await refundRecordsFor(
      adminWith({ orderRefunds: vi.fn().mockResolvedValue({ status: 500, body: {} }) }),
      principal,
      "t-1",
      "o-1",
    );
    expect(!rejected.ok && rejected.response.status).toBe(503);
    expect(!refused.ok && refused.response.status).toBe(503);
  });
});
