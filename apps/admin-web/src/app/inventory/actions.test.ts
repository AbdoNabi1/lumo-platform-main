import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FormState } from "@/lib/api/mutation";

const inventory = vi.hoisted(() => ({
  registerWarehouse: vi.fn(),
  deactivateWarehouse: vi.fn(),
  adjustStock: vi.fn(),
  receiveStock: vi.fn(),
  transferStock: vi.fn(),
  fetchAdjustments: vi.fn(),
}));
const session = vi.hoisted(() => ({ readSession: vi.fn() }));
const revalidatePath = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/inventory", () => ({
  adjustStock: inventory.adjustStock,
  commitReservation: vi.fn(),
  deactivateWarehouse: inventory.deactivateWarehouse,
  fetchAdjustments: inventory.fetchAdjustments,
  receiveStock: inventory.receiveStock,
  registerWarehouse: inventory.registerWarehouse,
  releaseReservation: vi.fn(),
  reserveStock: vi.fn(),
  transferStock: inventory.transferStock,
}));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("@/lib/auth/session", () => ({
  readSession: session.readSession,
  highestRole: (roles: readonly string[]) =>
    (["admin", "operator", "viewer"] as const).find((role) => roles.includes(role)),
}));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const {
  addLocationAction,
  adjustStockAction,
  deactivateLocationAction,
  loadAdjustmentsAction,
  receiveStockAction,
  saveStockBatchAction,
  transferStockAction,
} = await import("./actions");
const { en } = await import("@/messages/en");

const idle: FormState = { status: "idle" };

function form(fields: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.append(key, value);
  return formData;
}

beforeEach(() => {
  inventory.registerWarehouse.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
  inventory.deactivateWarehouse.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
  inventory.adjustStock.mockReset();
  inventory.receiveStock.mockReset();
  inventory.fetchAdjustments.mockReset();
  session.readSession.mockReset().mockResolvedValue({ roles: ["admin"] });
  revalidatePath.mockReset();
});

describe("addLocationAction (Plan 2B-3)", () => {
  it("registers the location by name, deriving its code from the name", async () => {
    const state = await addLocationAction(idle, form({ name: "Nasr City" }));

    expect(state).toEqual({ status: "success" });
    expect(inventory.registerWarehouse).toHaveBeenCalledWith(
      { code: "NASR-CITY", name: "Nasr City" },
      expect.any(String),
    );
    expect(revalidatePath).toHaveBeenCalledWith("/inventory");
  });

  it("gives an Arabic-only name a LOC-XXXX code", async () => {
    await addLocationAction(idle, form({ name: "فرع مدينة نصر" }));

    const [input] = inventory.registerWarehouse.mock.calls[0]!;
    expect(input.name).toBe("فرع مدينة نصر");
    expect(input.code).toMatch(/^LOC-[A-Z0-9]{4}$/);
  });

  it("trims the name", async () => {
    await addLocationAction(idle, form({ name: "  Alex  " }));

    expect(inventory.registerWarehouse).toHaveBeenCalledWith(
      { code: "ALEX", name: "Alex" },
      expect.any(String),
    );
  });

  it("refuses a blank name without calling the API", async () => {
    const state = await addLocationAction(idle, form({ name: "   " }));

    expect(state.status).toBe("error");
    if (state.status === "error") expect(state.fieldErrors["name"]).toBeDefined();
    expect(inventory.registerWarehouse).not.toHaveBeenCalled();
  });

  it("retries once with a suffixed code when the derived one is taken", async () => {
    inventory.registerWarehouse
      .mockResolvedValueOnce({ outcome: "conflict", message: "code exists" })
      .mockResolvedValueOnce({ outcome: "ok", data: {} });

    const state = await addLocationAction(idle, form({ name: "Nasr City" }));

    expect(state).toEqual({ status: "success" });
    expect(inventory.registerWarehouse).toHaveBeenCalledTimes(2);
    const [second] = inventory.registerWarehouse.mock.calls[1]!;
    expect(second.code).toMatch(/^NASR-CITY-[A-Z0-9]{4}$/);
  });

  it("shows the failure and does not refresh when registering fails", async () => {
    inventory.registerWarehouse.mockResolvedValue({ outcome: "error", message: "boom" });

    const state = await addLocationAction(idle, form({ name: "Nasr City" }));

    expect(state.status).toBe("error");
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("deactivateLocationAction (Plan 2B-3)", () => {
  it("deactivates the posted warehouse and refreshes the page", async () => {
    const state = await deactivateLocationAction(idle, form({ warehouseId: "w1" }));

    expect(state).toEqual({ status: "success" });
    expect(inventory.deactivateWarehouse).toHaveBeenCalledWith("w1", expect.any(String));
    expect(revalidatePath).toHaveBeenCalledWith("/inventory");
  });

  it("refuses a missing id without calling the API", async () => {
    const state = await deactivateLocationAction(idle, form({}));

    expect(state.status).toBe("error");
    expect(inventory.deactivateWarehouse).not.toHaveBeenCalled();
  });

  it("shows the failure and does not refresh when deactivating fails", async () => {
    inventory.deactivateWarehouse.mockResolvedValue({ outcome: "error", message: "boom" });

    const state = await deactivateLocationAction(idle, form({ warehouseId: "w1" }));

    expect(state.status).toBe("error");
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

const ADJUSTED_OK = {
  outcome: "ok",
  data: {
    outcome: "adjusted",
    itemId: "item-1",
    historyId: "hist-1",
    onHand: 8,
    reserved: 3,
    available: 5,
  },
};

function adjustEntry(n: number, body: Record<string, unknown> = {}) {
  return {
    opKey: `op-${n}`,
    request: {
      endpoint: "adjust",
      body: { productId: `p${n}`, variantId: `v${n}`, warehouseId: "w1", available: 5, ...body },
    },
  };
}

describe("saveStockBatchAction (wave 3a-2 / T6)", () => {
  it("saveStockBatchAction: two entries → two adjustStock calls with distinct Idempotency-Keys = their opKeys", async () => {
    expect.hasAssertions();
    inventory.adjustStock.mockResolvedValue(ADJUSTED_OK);

    const result = await saveStockBatchAction({
      entries: [
        adjustEntry(1),
        adjustEntry(2, { available: undefined, delta: -2, reason: "damaged" }),
      ],
    });

    expect(result).toEqual({
      status: "ok",
      results: [
        { opKey: "op-1", outcome: "saved", available: 5 },
        { opKey: "op-2", outcome: "saved", available: 5 },
      ],
    });
    expect(inventory.adjustStock).toHaveBeenCalledTimes(2);
    expect(inventory.adjustStock.mock.calls[0]).toEqual([
      { productId: "p1", variantId: "v1", warehouseId: "w1", available: 5 },
      "op-1",
    ]);
    expect(inventory.adjustStock.mock.calls[1]?.[1]).toBe("op-2");
    expect(inventory.adjustStock.mock.calls[1]?.[0]).toMatchObject({
      delta: -2,
      reason: "damaged",
    });
    expect(inventory.receiveStock).not.toHaveBeenCalled();
  });

  it("a receive entry goes to receiveStock with its own key", async () => {
    expect.hasAssertions();
    inventory.receiveStock.mockResolvedValue({
      outcome: "ok",
      data: {
        outcome: "received",
        itemId: "i",
        historyId: null,
        onHand: 3,
        reserved: 0,
        available: 3,
      },
    });
    const result = await saveStockBatchAction({
      entries: [
        {
          opKey: "op-r",
          request: {
            endpoint: "receive",
            body: { productId: "p1", variantId: "v1", warehouseId: "w1", quantity: 3 },
          },
        },
      ],
    });
    expect(result).toMatchObject({ status: "ok", results: [{ outcome: "saved", available: 3 }] });
    expect(inventory.receiveStock).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: 3 }),
      "op-r",
    );
  });

  it("retry resends the SAME endpoint, body and key", async () => {
    expect.hasAssertions();
    inventory.adjustStock.mockResolvedValueOnce({ outcome: "error", message: "fetch failed" });
    inventory.adjustStock.mockResolvedValueOnce(ADJUSTED_OK);
    const batch = { entries: [adjustEntry(1, { reason: "count", note: "shelf" })] };

    const first = await saveStockBatchAction(batch);
    expect(first).toMatchObject({ status: "ok", results: [{ opKey: "op-1", outcome: "unknown" }] });
    const second = await saveStockBatchAction(batch);
    expect(second).toMatchObject({ status: "ok", results: [{ opKey: "op-1", outcome: "saved" }] });
    expect(inventory.adjustStock.mock.calls[1]).toEqual(inventory.adjustStock.mock.calls[0]);
  });

  it("viewer → forbidden and no API call", async () => {
    expect.hasAssertions();
    for (const roles of [["viewer"], [], ["unknown-role"]]) {
      session.readSession.mockResolvedValue({ roles });
      const result = await saveStockBatchAction({ entries: [adjustEntry(1)] });
      expect(result).toEqual({ status: "forbidden", message: en.stockAdjust.server.forbidden });
    }
    session.readSession.mockResolvedValue(null);
    expect((await saveStockBatchAction({ entries: [adjustEntry(1)] })).status).toBe("forbidden");
    expect(inventory.adjustStock).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("invalid input → invalid and no API call", async () => {
    expect.hasAssertions();
    for (const raw of [
      null,
      {},
      { entries: [] },
      { entries: [adjustEntry(1, { available: undefined })] },
      { entries: [adjustEntry(1, { tenantId: "tenant-a" })] },
      { entries: [adjustEntry(1), adjustEntry(1)] },
    ]) {
      const result = await saveStockBatchAction(raw);
      expect(result).toEqual({ status: "invalid", message: en.stockAdjust.server.invalidBatch });
    }
    expect(inventory.adjustStock).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("classifies each entry independently: saved, refused (below Committed), unknown and a transport refusal", async () => {
    expect.hasAssertions();
    inventory.adjustStock
      .mockResolvedValueOnce(ADJUSTED_OK)
      .mockResolvedValueOnce({
        outcome: "conflict",
        message: "Cannot adjust on-hand below reserved",
        code: "BUSINESS_RULE",
      })
      .mockResolvedValueOnce({ outcome: "conflict", message: "in flight", code: "CONFLICT" })
      .mockResolvedValueOnce({ outcome: "unauthorized" });

    const result = await saveStockBatchAction({
      entries: [adjustEntry(1), adjustEntry(2), adjustEntry(3), adjustEntry(4)],
    });

    expect(result).toEqual({
      status: "ok",
      results: [
        { opKey: "op-1", outcome: "saved", available: 5 },
        {
          opKey: "op-2",
          outcome: "refused",
          message: en.stockAdjust.server.refusedBelowCommitted,
          rolledBack: true,
        },
        { opKey: "op-3", outcome: "unknown", message: en.stockAdjust.server.unknownInFlight },
        {
          opKey: "op-4",
          outcome: "refused",
          message: en.stockAdjust.server.refusedUnauthorized,
          rolledBack: false,
        },
      ],
    });
  });

  it("revalidates /inventory, /products and each /products/<id> after EVERY API-reaching attempt incl. refused and unknown", async () => {
    expect.hasAssertions();
    for (const outcome of [
      ADJUSTED_OK,
      { outcome: "invalid", message: "bad", fields: [] },
      { outcome: "error", message: "timeout" },
    ]) {
      revalidatePath.mockReset();
      inventory.adjustStock.mockReset().mockResolvedValue(outcome);
      await saveStockBatchAction({ entries: [adjustEntry(1), adjustEntry(2)] });
      const paths = revalidatePath.mock.calls.map((call) => call[0]);
      expect(paths).toEqual(["/inventory", "/products", "/products/p1", "/products/p2"]);
    }
  });

  it("unknown outcome keeps the entry frozen: a thrown fetch is unknown, never saved", async () => {
    expect.hasAssertions();
    inventory.adjustStock.mockRejectedValue(new Error("socket hang up"));
    const result = await saveStockBatchAction({ entries: [adjustEntry(1)] });
    expect(result).toEqual({
      status: "ok",
      results: [{ opKey: "op-1", outcome: "unknown", message: en.stockAdjust.server.unknownLost }],
    });
  });

  it("a malformed 2xx is an error outcome from the API layer and so unknown", async () => {
    expect.hasAssertions();
    inventory.adjustStock.mockResolvedValue({
      outcome: "error",
      message: "Admin API returned an unexpected response shape",
    });
    const result = await saveStockBatchAction({ entries: [adjustEntry(1)] });
    expect(result).toMatchObject({ results: [{ outcome: "unknown" }] });
  });
});

describe("the form-based receive and adjust actions carry the variant", () => {
  it("adjustStockAction posts the variant, so a multi-variant product is not a 422", async () => {
    expect.hasAssertions();
    inventory.adjustStock.mockResolvedValue(ADJUSTED_OK);
    const state = await adjustStockAction(
      idle,
      form({ productId: "p1", variantId: "v1", warehouseId: "w1", onHand: "9" }),
    );
    expect(state).toEqual({ status: "success" });
    expect(inventory.adjustStock).toHaveBeenCalledWith(
      { productId: "p1", variantId: "v1", warehouseId: "w1", onHand: 9 },
      expect.any(String),
    );
  });

  it("adjustStockAction without a variant keeps the single-variant body", async () => {
    expect.hasAssertions();
    inventory.adjustStock.mockResolvedValue(ADJUSTED_OK);
    await adjustStockAction(idle, form({ productId: "p1", warehouseId: "w1", onHand: "9" }));
    expect(inventory.adjustStock).toHaveBeenCalledWith(
      { productId: "p1", warehouseId: "w1", onHand: 9 },
      expect.any(String),
    );
  });

  it("receiveStockAction posts the variant too", async () => {
    expect.hasAssertions();
    inventory.receiveStock.mockResolvedValue({ outcome: "ok", data: {} });
    await receiveStockAction(
      idle,
      form({ productId: "p1", variantId: "v2", warehouseId: "w1", quantity: "4" }),
    );
    expect(inventory.receiveStock).toHaveBeenCalledWith(
      { productId: "p1", variantId: "v2", warehouseId: "w1", quantity: 4 },
      expect.any(String),
    );
  });
});

describe("loadAdjustmentsAction (the history drawer's read)", () => {
  it("reads one variant's history through the server-only fetcher", async () => {
    expect.hasAssertions();
    const page = { outcome: "ok", items: [], pageInfo: { hasNextPage: false, endCursor: null } };
    inventory.fetchAdjustments.mockResolvedValue(page);
    expect(await loadAdjustmentsAction({ productId: "p1", variantId: "v1" })).toBe(page);
    expect(inventory.fetchAdjustments).toHaveBeenCalledWith({
      productId: "p1",
      variantId: "v1",
      first: 30,
    });
    await loadAdjustmentsAction({ productId: "p1", variantId: "v1", after: "cursor-1" });
    expect(inventory.fetchAdjustments).toHaveBeenLastCalledWith({
      productId: "p1",
      variantId: "v1",
      first: 30,
      after: "cursor-1",
    });
  });

  it("refuses untrusted input without calling the API", async () => {
    expect.hasAssertions();
    for (const raw of [
      null,
      "x",
      [],
      {},
      { productId: "p1" },
      { variantId: "v1" },
      { productId: "", variantId: "v1" },
      { productId: "p1", variantId: 5 },
      { productId: "p1", variantId: "v1", after: "" },
      { productId: "p1", variantId: "v1", after: "x".repeat(201) },
      { productId: "p1", variantId: "v1", warehouseId: "w1" },
      { productId: "p1", variantId: "v1", first: 100000 },
    ]) {
      const result = await loadAdjustmentsAction(raw);
      expect(result.outcome).toBe("error");
    }
    expect(inventory.fetchAdjustments).not.toHaveBeenCalled();
  });
});

describe("loadAdjustmentsAction — the shipped-order opt-in (wave 3b-1b)", () => {
  it("forwards includeOrderShipments only when the drawer sends the literal true", async () => {
    expect.hasAssertions();
    inventory.fetchAdjustments.mockReset();
    inventory.fetchAdjustments.mockResolvedValue({ outcome: "ok", items: [], pageInfo: {} });
    await loadAdjustmentsAction({ productId: "p1", variantId: "v1", includeOrderShipments: true });
    expect(inventory.fetchAdjustments).toHaveBeenLastCalledWith({
      productId: "p1",
      variantId: "v1",
      first: 30,
      includeOrderShipments: true,
    });
    for (const bad of ["true", 1, null, {}]) {
      const result = await loadAdjustmentsAction({
        productId: "p1",
        variantId: "v1",
        includeOrderShipments: bad,
      });
      expect(result.outcome).toBe("error");
    }
    expect(inventory.fetchAdjustments).toHaveBeenCalledTimes(1);
  });

  it("false is the same as absent: nothing is forwarded", async () => {
    expect.hasAssertions();
    inventory.fetchAdjustments.mockReset();
    inventory.fetchAdjustments.mockResolvedValue({ outcome: "ok", items: [], pageInfo: {} });
    await loadAdjustmentsAction({ productId: "p1", variantId: "v1", includeOrderShipments: false });
    expect(inventory.fetchAdjustments).toHaveBeenLastCalledWith({
      productId: "p1",
      variantId: "v1",
      first: 30,
    });
  });
});

describe("transferStockAction: the same values sent again", () => {
  const values = {
    productId: "p1",
    sourceWarehouseId: "w1",
    destinationWarehouseId: "w2",
    quantity: "3",
  };
  const lost = { outcome: "error", message: "timeout" } as const;
  const keyOf = (call: number) => inventory.transferStock.mock.calls[call]![1] as string;

  beforeEach(() => {
    inventory.transferStock.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
  });

  /** Sends `first`, gets `answer`, sends `next` from the state that came back. */
  async function twice(answer: unknown, next: Record<string, string> = values) {
    inventory.transferStock.mockResolvedValueOnce(answer);
    const state = await transferStockAction(idle, form(values));
    await transferStockAction(state, form(next));
    return [keyOf(0), keyOf(1)] as const;
  }

  it.each([
    ["no reply", lost],
    ["a server error", { outcome: "error", message: "500", status: 500 }],
    ["a session that ended", { outcome: "unauthorized" }],
    ["the first still running", { outcome: "conflict", message: "Busy", retryable: true }],
    ["a 409 that could not be read", { outcome: "conflict", message: "Conflict" }],
  ])("goes out under the same key after %s", async (_name, answer) => {
    const [first, second] = await twice(answer);

    expect(second).toBe(first);
  });

  it("goes out under a new key after a success", async () => {
    const [first, second] = await twice({ outcome: "ok", data: {} });

    expect(second).not.toBe(first);
  });

  it.each([
    ["conflict", { outcome: "conflict", message: "Not enough stock", retryable: false }],
    ["invalid", { outcome: "invalid", message: "Refused", fields: [] }],
    ["not_found", { outcome: "not_found" }],
  ])("goes out under a new key after a refusal (%s), which the API would replay", async (_n, a) => {
    const [first, second] = await twice(a);

    expect(second).not.toBe(first);
  });

  it("goes out under a new key when a value changed", async () => {
    const [first, second] = await twice(lost, { ...values, quantity: "4" });

    expect(second).not.toBe(first);
  });

  it("keeps the key across a send refused in the browser's own checks", async () => {
    inventory.transferStock.mockResolvedValueOnce(lost);
    const state = await transferStockAction(idle, form(values));
    const refused = await transferStockAction(state, form({ ...values, quantity: "x" }));
    await transferStockAction(refused, form(values));

    expect(keyOf(1)).toBe(keyOf(0));
  });
});
