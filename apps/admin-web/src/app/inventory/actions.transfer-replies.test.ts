import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which replies end a transfer's attempt, read through the real API client: the key of the next
 * send with the same values is what decides whether stock can move twice.
 */
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const { transferStockAction } = await import("./actions");

function values(): FormData {
  const formData = new FormData();
  formData.append("productId", "p1");
  formData.append("sourceWarehouseId", "w1");
  formData.append("destinationWarehouseId", "w2");
  formData.append("quantity", "3");
  return formData;
}

const fetched = vi.fn();
const keyOf = (call: number) =>
  (fetched.mock.calls[call]![1] as { headers: Record<string, string> }).headers["idempotency-key"];

beforeEach(() => {
  fetched.mockReset();
  vi.stubGlobal("fetch", fetched);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Sends the values, gets `status` with `body`, sends the same values again. */
async function sentTwice(status: number, body: string) {
  fetched.mockImplementation(async () => new Response(body, { status }));
  const state = await transferStockAction({ status: "idle" }, values());
  await transferStockAction(state, values());
  expect(fetched).toHaveBeenCalledTimes(2);
  return [keyOf(0), keyOf(1)] as const;
}

const json = JSON.stringify;

describe("a transfer sent again after a reply", () => {
  it.each([
    ["a 409 nobody can read", 409, "<html>proxy</html>"],
    ["a 409 that does not say it is final", 409, json({ code: "CONFLICT", message: "x" })],
    ["a 409 in the nested shape that does not say", 409, json({ error: { code: "CONFLICT" } })],
    [
      "a retryable 409, however it is worded",
      409,
      json({ code: "CONFLICT", message: "Still busy", retryable: true }),
    ],
    ["a server error", 500, json({ code: "UNEXPECTED", message: "x", retryable: true })],
  ])("keeps its key after %s", async (_name, status, body) => {
    const [first, second] = await sentTwice(status, body);

    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it.each([
    ["a final 409", 409, json({ code: "BUSINESS_RULE", message: "no stock", retryable: false })],
    ["a final 409 in the nested shape", 409, json({ error: { retryable: false } })],
    ["a 422", 422, json({ code: "VALIDATION", message: "x", fields: [] })],
    ["a 404", 404, json({ code: "NOT_FOUND", message: "x" })],
  ])("takes a new key after %s", async (_name, status, body) => {
    const [first, second] = await sentTwice(status, body);

    expect(second).not.toBe(first);
  });
});
