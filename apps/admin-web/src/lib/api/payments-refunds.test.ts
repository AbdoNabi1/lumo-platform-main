import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { cookiesMock, jwtVerifyMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  jwtVerifyMock: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({ createRemoteJWKSet: vi.fn(() => ({})), jwtVerify: jwtVerifyMock }));

const { checkRefund, settleRefund } = await import("./payments");

const ANSWER = {
  paymentIntentId: "intent/1",
  status: "refunded",
  refundId: "refund-1",
  state: "completed",
  settledBy: "staff",
};

function answer(status: number, body: unknown) {
  const fetchMock = vi.fn().mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
  return fetchMock;
}

beforeEach(() => {
  expect.hasAssertions();
  cookiesMock.mockResolvedValue({ get: () => undefined });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const settle = () =>
  settleRefund("intent/1", "refund-1", { outcome: "not_paid", note: "not there" }, "key-1");
const check = () => checkRefund("intent/1", "refund-1", "key-1");

describe("an unconfirmed refund's own writes", () => {
  it.each([
    ["settlement", settle, { outcome: "not_paid", note: "not there" }],
    ["check", check, undefined],
  ] as const)("%s posts to the refund it names, with 30 seconds", async (path, run, body) => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const fetchMock = answer(200, ANSWER);
    expect(await run()).toEqual({ outcome: "ok", data: ANSWER });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `http://runtime.test/api/v1/payment-intents/intent%2F1/refunds/refund-1/${path}`,
    );
    expect(init.method).toBe("POST");
    expect(init.body === undefined ? undefined : JSON.parse(init.body as string)).toEqual(body);
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 30_000);
    timer.mockRestore();
  });

  it.each([
    {},
    { ...ANSWER, refundId: "refund-2" },
    { ...ANSWER, state: "paid" },
    { ...ANSWER, settledBy: undefined },
  ])("an answer that is not about this refund, or not known, proves nothing: %j", async (body) => {
    answer(200, body);
    expect((await settle()).outcome).toBe("error");
    expect((await check()).outcome).toBe("error");
  });
});
