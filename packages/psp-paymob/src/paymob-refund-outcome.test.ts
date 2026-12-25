import { describe, expect, it, vi } from "vitest";
import { isRefundOutcomeReader, RefundRefusedError } from "@platform/contracts";
import type { Logger } from "@platform/utils";
import {
  PaymobApiError,
  PaymobPaymentProvider,
  type HttpFetch,
  type PaymobPaymentProviderOptions,
} from "./paymob-payment-provider";

/** M1: a refund ends completed, refused (proven) or unconfirmed (everything else). */

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

const raw = (status: number, text: string) => ({ status, text: async () => text });
const json = (status: number, body: unknown) => raw(status, JSON.stringify(body));

function provider(
  fetch: HttpFetch,
  overrides: Partial<PaymobPaymentProviderOptions> = {},
): PaymobPaymentProvider {
  return new PaymobPaymentProvider({
    secretKey: "egy_sk_test_secret",
    hmacSecret: "hmac-secret",
    publicKey: "egy_pk_test_public",
    integrationId: 158,
    motoIntegrationId: 159,
    region: "egy",
    fetch,
    logger: silentLogger,
    ...overrides,
  });
}

const COMPLETED = Symbol("completed");

/** What `refund()` did: `COMPLETED`, or the value it rejected with. */
const settle = (call: Promise<void>): Promise<unknown> =>
  call.then(
    () => COMPLETED,
    (error: unknown) => error,
  );

function expectRefused(result: unknown): void {
  expect(result).toBeInstanceOf(RefundRefusedError);
}

/** Rejected, and NOT as a proven refusal - a bare `rejects.toThrow()` cannot tell the two apart. */
function expectUnconfirmed(result: unknown): void {
  expect(result).not.toBe(COMPLETED);
  expect(result).not.toBeInstanceOf(RefundRefusedError);
}

async function refundAnswering(response: { status: number; text(): Promise<string> }) {
  const fetch = vi.fn<HttpFetch>().mockResolvedValue(response);
  const result = await settle(provider(fetch).refund("192036465", 500, "k"));
  expect(fetch).toHaveBeenCalledTimes(1);
  return result;
}

describe("Paymob refund outcome - 2xx answers", () => {
  it.each([
    ["P1 success, not pending", 200, { success: true, pending: false }],
    ["P2 success, no pending flag", 200, { success: true }],
    ["P17 any 2xx", 201, { success: true, pending: false }],
  ])("%s -> completed", async (_name, status, body) => {
    expect(await refundAnswering(json(status, body))).toBe(COMPLETED);
  });

  it("P5 success:false, not pending -> refused", async () => {
    expectRefused(await refundAnswering(json(200, { success: false, pending: false })));
  });

  it.each([
    ["P3 success but pending", { success: true, pending: true }],
    ["P4 not successful but pending", { success: false, pending: true }],
    ["P6 no success field", {}],
    ['P8 success is the string "true"', { success: "true" }],
    ['P8 success is the string "false"', { success: "false" }],
    ["P8 success is 1", { success: 1 }],
    ["P8 success is 0", { success: 0 }],
    ["P9 null", null],
    ["P9 array", []],
    ["P9 string", "ok"],
    ["P9 number", 7],
  ])("%s -> unconfirmed", async (_name, body) => {
    expectUnconfirmed(await refundAnswering(json(200, body)));
  });

  it("P7 empty body -> unconfirmed", async () => {
    expectUnconfirmed(await refundAnswering(raw(200, "")));
  });

  it("P10 non-JSON body -> unconfirmed", async () => {
    expectUnconfirmed(await refundAnswering(raw(200, "<html>")));
  });
});

describe("Paymob refund outcome - non-2xx answers", () => {
  it.each([400, 401, 403, 404, 422])("P11 JSON %i -> refused", async (status) => {
    expectRefused(await refundAnswering(json(status, { detail: "x" })));
  });

  it.each([402, 405, 406, 408, 409, 410, 415, 425, 429])(
    "P12 JSON %i -> unconfirmed",
    async (status) => {
      expectUnconfirmed(await refundAnswering(json(status, { detail: "x" })));
    },
  );

  it.each([500, 502, 503, 504])("P13 JSON %i -> unconfirmed", async (status) => {
    expectUnconfirmed(await refundAnswering(json(status, { detail: "x" })));
  });

  it.each([400, 401, 403, 404, 422])("P14 non-JSON %i -> unconfirmed", async (status) => {
    expectUnconfirmed(await refundAnswering(raw(status, "<html>")));
  });

  it.each([400, 403])("P15 empty body %i -> unconfirmed", async (status) => {
    expectUnconfirmed(await refundAnswering(raw(status, "")));
  });

  it.each(["null", "[]", '"x"', "7"])(
    "JSON 400 that is not an object (%s) -> unconfirmed",
    async (body) => {
      expectUnconfirmed(await refundAnswering(raw(400, body)));
    },
  );

  it("P16 302 with a JSON body -> unconfirmed", async () => {
    expectUnconfirmed(await refundAnswering(json(302, { detail: "moved" })));
  });
});

describe("Paymob refund outcome - never sent, and no answer", () => {
  it.each(["pi_x", "", "12a"])("P18 reference %j -> refused without a call", async (ref) => {
    const fetch = vi.fn<HttpFetch>();
    expectRefused(await settle(provider(fetch).refund(ref, 500, "k")));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("P19 the request fails on the socket -> unconfirmed", async () => {
    const fetch = vi.fn<HttpFetch>().mockRejectedValue(new TypeError("ECONNRESET"));
    expectUnconfirmed(await settle(provider(fetch).refund("192036465", 500, "k")));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("P20 timeout abort -> unconfirmed", async () => {
    let signal: AbortSignal | undefined;
    const fetch = vi.fn<HttpFetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          signal = init?.signal;
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("The operation was aborted")),
          );
        }),
    );
    expectUnconfirmed(
      await settle(provider(fetch, { timeoutMs: 5 }).refund("192036465", 500, "k")),
    );
    expect(signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("P21 the body cannot be read after a 200 -> unconfirmed", async () => {
    expectUnconfirmed(
      await refundAnswering({ status: 200, text: () => Promise.reject(new Error("socket lost")) }),
    );
  });
});

describe("Paymob refund errors carry no credential or raw body", () => {
  it.each([
    ["P22 refused", json(400, { detail: "bad Token egy_sk_test_secret", echo: "raw-marker" })],
    ["P22 unconfirmed", json(500, { detail: "bad Token egy_sk_test_secret", echo: "raw-marker" })],
    ["P22 non-JSON", raw(500, "<html>Token egy_sk_test_secret raw-marker</html>")],
  ])("%s", async (_name, response) => {
    const result = (await refundAnswering(response)) as Error & { cause?: unknown };
    const text = `${result.message} ${String((result.cause as Error | undefined)?.message ?? "")}`;
    expect(text).not.toContain("egy_sk_test_secret");
    expect(text).not.toContain("raw-marker");
  });
});

describe("Paymob classification stays inside refund()", () => {
  const request = {
    tenantId: "tenant-a",
    orderRef: "order-1",
    amountMinor: 2000,
    currency: "EGP",
    idempotencyKey: "intent-1:create",
  };

  it("createIntent on a JSON 400 still throws PaymobApiError, not a refund refusal", async () => {
    const fetch = vi.fn<HttpFetch>().mockResolvedValue(json(400, { detail: "nope" }));
    const result = await settle(provider(fetch).createIntent(request) as Promise<never>);
    expect(result).toBeInstanceOf(PaymobApiError);
    expectUnconfirmed(result);
  });

  it("chargeStoredMethod on a JSON 400 still throws PaymobApiError, not a refund refusal", async () => {
    const fetch = vi.fn<HttpFetch>().mockResolvedValue(json(400, { detail: "nope" }));
    const result = await settle(
      provider(fetch).chargeStoredMethod({
        ...request,
        storedMethodToken: "token-1",
      }) as Promise<never>,
    );
    expect(result).toBeInstanceOf(PaymobApiError);
    expectUnconfirmed(result);
  });

  it("offers no outcome reader: a Paymob refund can only be settled by staff (M4)", () => {
    const paymob = provider(vi.fn<HttpFetch>());
    expect("readRefundOutcome" in paymob).toBe(false);
    expect(isRefundOutcomeReader(paymob)).toBe(false);
  });
});
