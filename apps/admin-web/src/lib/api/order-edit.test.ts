import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Wave 3b-4a: the two edit calls as they reach the network.
const { cookiesMock } = vi.hoisted(() => ({ cookiesMock: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({ createRemoteJWKSet: vi.fn(() => ({})), jwtVerify: vi.fn() }));

const { previewOrderEdit, saveOrderEdit } = await import("./order-edit");

const ORDER = "00000000-0000-4000-8000-000000000001";
const reply = (status: number, body: unknown) => {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};
const changes = { lines: [], add: [], shippingMinor: 7000 };
const body = { ...changes, attemptId: "a", orderVersion: 1, expectedTotalMinor: 5 };

beforeEach(() => {
  expect.hasAssertions();
  cookiesMock.mockResolvedValue({ get: () => undefined });
});
afterEach(() => vi.unstubAllGlobals());

describe("the order edit calls", () => {
  it.each([
    ["preview", () => previewOrderEdit(ORDER, changes), "/edits/preview", changes],
    ["save", () => saveOrderEdit(ORDER, body), "/edits", body],
  ])(
    "%s: posts the body to the order, with no idempotency key",
    async (_name, call, path, sent) => {
      const fetchMock = reply(200, {});
      await call();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url.endsWith(`/api/v1/orders/${ORDER}${path}`)).toBe(true);
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual(sent);
      expect(Object.keys(init.headers as Record<string, string>)).not.toContain("idempotency-key");
    },
  );

  it("a 409 keeps its body: the block, the preview and the shortages are beside the code", async () => {
    const refusal = { code: "ORDER_NOT_EDITABLE", message: "x", blockedBy: "label" };
    reply(409, refusal);
    expect(await saveOrderEdit(ORDER, body)).toMatchObject({
      outcome: "conflict",
      code: "ORDER_NOT_EDITABLE",
      body: refusal,
    });
  });

  it("a 200 that is not the shape promised is no success", async () => {
    reply(200, { orderId: ORDER });
    expect((await saveOrderEdit(ORDER, body)).outcome).toBe("error");
    reply(200, { orderVersion: 1 });
    expect((await previewOrderEdit(ORDER, changes)).outcome).toBe("error");
  });
});
