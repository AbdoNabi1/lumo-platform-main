import { describe, expect, it, vi } from "vitest";
import { RefundRefusedError } from "@platform/contracts";
import type { Logger } from "@platform/utils";
import {
  StripeApiError,
  StripePaymentProvider,
  type HttpFetch,
  type StripePaymentProviderOptions,
} from "./stripe-payment-provider";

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
const errorBody = (status: number, error: Record<string, unknown> = { message: "no" }) =>
  json(status, { error });

function provider(
  fetch: HttpFetch,
  overrides: Partial<StripePaymentProviderOptions> = {},
): StripePaymentProvider {
  return new StripePaymentProvider({
    secretKey: "sk_test_123",
    webhookSecret: "whsec_x",
    fetch,
    logger: silentLogger,
    ...overrides,
  });
}

const COMPLETED = Symbol("completed");

/** What a call did: `COMPLETED`, or the value it rejected with. */
const settle = (call: Promise<unknown>): Promise<unknown> =>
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

const refund = (p: StripePaymentProvider) =>
  p.refund("pi_123", 1000, "idem-refund-1", { refundId: "refund-1" });

async function refundAnswering(response: { status: number; text(): Promise<string> }) {
  const fetch = vi.fn<HttpFetch>().mockResolvedValue(response);
  const result = await settle(refund(provider(fetch)));
  expect(fetch).toHaveBeenCalledTimes(1);
  return result;
}

describe("Stripe refund outcome - 2xx answers follow the refund status", () => {
  it("S1 succeeded -> completed", async () => {
    expect(await refundAnswering(json(200, { id: "re_1", status: "succeeded" }))).toBe(COMPLETED);
  });

  it.each(["failed", "canceled"])("S2 status %s -> refused", async (status) => {
    expectRefused(await refundAnswering(json(200, { id: "re_1", status })));
  });

  it.each(["pending", "requires_action"])("S3 status %s -> unconfirmed", async (status) => {
    expectUnconfirmed(await refundAnswering(json(200, { id: "re_1", status })));
  });

  it.each([
    ["no status", '{"id":"re_1"}'],
    ["empty object", "{}"],
    ["empty body", ""],
    ["upper case", '{"status":"SUCCEEDED"}'],
    ["unknown status", '{"status":"x"}'],
    ["null", "null"],
    ["array", "[]"],
    ["non-JSON", "<html>"],
  ])("S4 %s -> unconfirmed", async (_name, body) => {
    expectUnconfirmed(await refundAnswering(raw(200, body)));
  });
});

describe("Stripe refund outcome - non-2xx answers", () => {
  it.each([400, 401, 402, 403, 404])("S5 JSON error %i -> refused", async (status) => {
    expectRefused(await refundAnswering(errorBody(status)));
  });

  it("S5 an idempotency_error on 400 is not proof -> unconfirmed", async () => {
    expectUnconfirmed(
      await refundAnswering(errorBody(400, { type: "idempotency_error", message: "key reused" })),
    );
  });

  it.each([405, 408, 422, 425, 429])("S6 JSON error %i -> unconfirmed", async (status) => {
    expectUnconfirmed(await refundAnswering(errorBody(status)));
  });

  it("S6 409 idempotency_key_in_use -> unconfirmed", async () => {
    expectUnconfirmed(
      await refundAnswering(errorBody(409, { code: "idempotency_key_in_use", message: "busy" })),
    );
  });

  it.each([302, 500, 502, 503])("S7 JSON %i -> unconfirmed", async (status) => {
    expectUnconfirmed(await refundAnswering(errorBody(status)));
  });

  it.each([401, 403, 404])("S8 non-JSON %i -> unconfirmed", async (status) => {
    expectUnconfirmed(await refundAnswering(raw(status, "<html>")));
  });

  it.each(["", "null", "[]", '"x"'])(
    "S8 a 400 body that is not a JSON object (%j) -> unconfirmed",
    async (body) => {
      expectUnconfirmed(await refundAnswering(raw(400, body)));
    },
  );
});

describe("Stripe refund outcome - no answer", () => {
  it("S9 the request fails -> unconfirmed", async () => {
    const fetch = vi.fn<HttpFetch>().mockRejectedValue(new TypeError("ECONNRESET"));
    expectUnconfirmed(await settle(refund(provider(fetch))));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("S9 timeout abort -> unconfirmed", async () => {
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
    expectUnconfirmed(await settle(refund(provider(fetch, { timeoutMs: 5 }))));
    expect(signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("Stripe refund request", () => {
  async function sent(context?: { refundId: string }) {
    const fetch = vi.fn<HttpFetch>().mockResolvedValue(json(200, { status: "succeeded" }));
    await provider(fetch).refund("pi_123", 1000, "idem-refund-1", context);
    const [url, init] = fetch.mock.calls[0]!;
    return { url, init, body: new URLSearchParams(init?.body ?? "") };
  }

  it("S10 tags the refund with our id and leaves the rest of the request as it was", async () => {
    const { url, init, body } = await sent({ refundId: "refund-1" });

    expect(url).toBe("https://api.stripe.com/v1/refunds");
    expect(init?.method).toBe("POST");
    expect(body.get("metadata[refund_id]")).toBe("refund-1");
    expect(body.get("payment_intent")).toBe("pi_123");
    expect(body.get("amount")).toBe("1000");
    expect(init?.headers?.["Idempotency-Key"]).toBe("idem-refund-1");
    expect(init?.headers?.["Content-Type"]).toBe("application/x-www-form-urlencoded");
  });

  it("sends no metadata when no refund id is given", async () => {
    const { body } = await sent();
    expect([...body.keys()].sort()).toEqual(["amount", "payment_intent"]);
  });
});

describe("Stripe classification stays inside refund()", () => {
  const badRequest = () => vi.fn<HttpFetch>().mockResolvedValue(errorBody(400));

  it.each([
    [
      "createIntent",
      (p: StripePaymentProvider) =>
        p.createIntent({
          tenantId: "t-1",
          orderRef: "order-1",
          amountMinor: 100,
          currency: "USD",
          idempotencyKey: "idem-1",
        }),
    ],
    ["capture", (p: StripePaymentProvider) => p.capture("pi_123", "idem-1")],
    ["cancel", (p: StripePaymentProvider) => p.cancel("pi_123", "idem-1")],
  ])("S11 %s on a JSON 400 still throws StripeApiError", async (_name, call) => {
    const result = await settle(call(provider(badRequest())));
    expect(result).toBeInstanceOf(StripeApiError);
    expectUnconfirmed(result);
  });
});
