import { afterEach, describe, expect, it, vi } from "vitest";
import { isRefundOutcomeReader, type RefundOutcomeQuery } from "@platform/contracts";
import type { Logger } from "@platform/utils";
import {
  StripePaymentProvider,
  type HttpFetch,
  type StripePaymentProviderOptions,
} from "./stripe-payment-provider";

/**
 * M4 / amendments N2: the reader only READS. It may say `refused` for a refund it cannot find only
 * when the listing is complete, holds no untagged refund of the same amount, and the refund was sent
 * at least 10 minutes ago.
 */

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

const SENT_AT = new Date("2026-12-01T10:00:00.000Z");
const MINUTE = 60_000;

const query: RefundOutcomeQuery = {
  providerRef: "pi_123",
  refundId: "refund-1",
  amountMinor: 500,
  sentAt: SENT_AT,
};

type Response = { status: number; text(): Promise<string> };
const raw = (status: number, text: string): Response => ({ status, text: async () => text });
const json = (status: number, body: unknown): Response => raw(status, JSON.stringify(body));
const page = (data: unknown[], hasMore = false): Response =>
  json(200, { object: "list", data, has_more: hasMore });

/** A refund of ours as Stripe lists it. */
const ours = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "re_ours",
  amount: 500,
  status,
  metadata: { refund_id: "refund-1" },
  ...extra,
});
const other = (extra: Record<string, unknown> = {}) => ({
  id: "re_other",
  amount: 100,
  status: "succeeded",
  metadata: { refund_id: "refund-other" },
  ...extra,
});

/**
 * Answers with the given responses in order (the last one repeats). `new Request` makes a GET with a
 * body fail here exactly as it does in Node.
 */
function listing(...responses: Response[]) {
  let next = 0;
  return vi.fn<HttpFetch>().mockImplementation(async (url, init) => {
    new Request(url, init);
    const response = responses[Math.min(next, responses.length - 1)]!;
    next += 1;
    return response;
  });
}

function provider(
  fetch: HttpFetch,
  msAfterSent: number,
  overrides: Partial<StripePaymentProviderOptions> = {},
): StripePaymentProvider {
  return new StripePaymentProvider({
    secretKey: "sk_test_123",
    webhookSecret: "whsec_x",
    fetch,
    logger: silentLogger,
    now: () => new Date(SENT_AT.getTime() + msAfterSent),
    ...overrides,
  });
}

const read = (fetch: HttpFetch, msAfterSent: number) =>
  provider(fetch, msAfterSent).readRefundOutcome(query);

afterEach(() => {
  vi.useRealTimers();
});

describe("Stripe refund outcome reader - a match", () => {
  it("R1 succeeded -> completed", async () => {
    expect(await read(listing(page([ours("succeeded")])), MINUTE)).toBe("completed");
  });

  it.each(["failed", "canceled"])("R2 %s -> refused, even inside the window", async (status) => {
    expect(await read(listing(page([ours(status)])), MINUTE)).toBe("refused");
  });

  it.each(["pending", "requires_action", "something_new"])(
    "R3 %s -> unknown, however old",
    async (status) => {
      expect(await read(listing(page([ours(status)])), 60 * MINUTE)).toBe("unknown");
    },
  );

  it.each(["succeeded", "failed"])(
    "N2 a match of another amount (%s) -> unknown",
    async (status) => {
      expect(await read(listing(page([ours(status, { amount: 499 })])), 60 * MINUTE)).toBe(
        "unknown",
      );
    },
  );

  it("a succeeded match answers at once, without reading further pages", async () => {
    const fetch = listing(page([ours("succeeded")], true));
    expect(await read(fetch, MINUTE)).toBe("completed");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a failed match is not final until every page is read", async () => {
    const fetch = listing(
      page([ours("failed")], true),
      page([ours("succeeded", { id: "re_ours_2" })]),
    );
    expect(await read(fetch, MINUTE)).toBe("completed");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("a failed match with a later page that cannot be read -> unknown", async () => {
    const fetch = listing(page([ours("failed")], true), json(500, { error: {} }));
    expect(await read(fetch, 60 * MINUTE)).toBe("unknown");
  });
});

describe("Stripe refund outcome reader - no match", () => {
  it("R4 one millisecond before 10 minutes -> unknown", async () => {
    expect(await read(listing(page([other()])), 10 * MINUTE - 1)).toBe("unknown");
  });

  it("R5 exactly 10 minutes -> refused", async () => {
    expect(await read(listing(page([other()])), 10 * MINUTE)).toBe("refused");
  });

  it("R6 an empty complete list -> refused", async () => {
    expect(await read(listing(page([])), 30 * MINUTE)).toBe("refused");
  });

  it("R7 a tagged refund of the same amount for another id is not ours -> refused", async () => {
    expect(await read(listing(page([other({ amount: 500 })])), 30 * MINUTE)).toBe("refused");
  });

  it.each([
    ["no metadata", { amount: 500, metadata: undefined }],
    ["empty metadata", { amount: 500, metadata: {} }],
    ["empty refund_id", { amount: 500, metadata: { refund_id: "" } }],
  ])("R8 the same amount with %s may be ours -> unknown", async (_name, extra) => {
    expect(await read(listing(page([other(extra)])), 30 * MINUTE)).toBe("unknown");
  });

  it("R8 an untagged refund of the same amount on an earlier page still counts", async () => {
    const fetch = listing(page([other({ amount: 500, metadata: {} })], true), page([]));
    expect(await read(fetch, 30 * MINUTE)).toBe("unknown");
  });

  it("an untagged refund of another amount does not block -> refused", async () => {
    expect(await read(listing(page([other({ amount: 100, metadata: {} })])), 30 * MINUTE)).toBe(
      "refused",
    );
  });

  it("an invalid sent time never releases -> unknown", async () => {
    const stripe = provider(listing(page([])), 30 * MINUTE);
    expect(await stripe.readRefundOutcome({ ...query, sentAt: new Date("x") })).toBe("unknown");
  });

  it("uses the real clock when none is injected", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(SENT_AT.getTime() + 10 * MINUTE));
    const stripe = provider(listing(page([])), 0, { now: undefined });
    expect(await stripe.readRefundOutcome(query)).toBe("refused");
    vi.setSystemTime(new Date(SENT_AT.getTime() + MINUTE));
    expect(await stripe.readRefundOutcome(query)).toBe("unknown");
  });
});

describe("Stripe refund outcome reader - pagination", () => {
  it("R9 follows has_more from the last id of the page", async () => {
    const fetch = listing(
      page([other({ id: "re_a" }), other({ id: "re_b" })], true),
      page([ours("succeeded")]),
    );
    expect(await read(fetch, 30 * MINUTE)).toBe("completed");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new URL(fetch.mock.calls[0]![0]).searchParams.has("starting_after")).toBe(false);
    expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("starting_after")).toBe("re_b");
  });

  it("R10 a later page that fails -> unknown, not 'complete with no match'", async () => {
    const fetch = listing(page([other()], true), json(500, { error: {} }));
    expect(await read(fetch, 30 * MINUTE)).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("R11 has_more with an empty page cannot be followed -> unknown", async () => {
    const fetch = listing(page([], true), page([]));
    expect(await read(fetch, 30 * MINUTE)).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops after 10 pages -> unknown", async () => {
    const fetch = listing(page([other()], true));
    expect(await read(fetch, 30 * MINUTE)).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(10);
  });

  it("a tenth page that ends the list is still complete", async () => {
    const more = page([other()], true);
    const fetch = listing(more, more, more, more, more, more, more, more, more, page([other()]));
    expect(await read(fetch, 30 * MINUTE)).toBe("refused");
    expect(fetch).toHaveBeenCalledTimes(10);
  });
});

describe("Stripe refund outcome reader - anything unreadable is unknown", () => {
  it.each<[string, Response]>([
    ["R12 500", json(500, { error: {} })],
    ["R12 JSON 401", json(401, { error: { message: "no" } })],
    ["R12 JSON 404", json(404, { error: { message: "no" } })],
    ["R12 500 carrying a list", json(500, { data: [], has_more: false })],
    ["R12 non-JSON 200", raw(200, "<html>")],
    ["R12 empty 200", raw(200, "")],
    ["R12 null 200", raw(200, "null")],
    ["R13 no data array", json(200, { object: "list", has_more: false })],
    ["R13 data is not an array", json(200, { data: {}, has_more: false })],
    ["has_more missing", json(200, { data: [] })],
    ["has_more not a boolean", json(200, { data: [], has_more: "false" })],
    ["an entry that is not an object", json(200, { data: [null], has_more: false })],
  ])("%s", async (_name, response) => {
    await expect(read(listing(response), 30 * MINUTE)).resolves.toBe("unknown");
  });

  it("R12 the request fails -> unknown, never throws", async () => {
    const fetch = vi.fn<HttpFetch>().mockRejectedValue(new TypeError("ECONNRESET"));
    await expect(read(fetch, 30 * MINUTE)).resolves.toBe("unknown");
  });

  it("R12 timeout abort -> unknown", async () => {
    const fetch = vi.fn<HttpFetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("The operation was aborted")),
          );
        }),
    );
    const stripe = provider(fetch, 30 * MINUTE, { timeoutMs: 5 });
    await expect(stripe.readRefundOutcome(query)).resolves.toBe("unknown");
  });
});

describe("Stripe refund outcome reader - the request", () => {
  it("R14 lists only this payment intent's refunds, 100 at a time", async () => {
    const fetch = listing(page([ours("succeeded")]));
    await provider(fetch, MINUTE).readRefundOutcome({ ...query, providerRef: "pi_1&limit=1 2" });

    const url = new URL(fetch.mock.calls[0]![0]);
    expect(`${url.origin}${url.pathname}`).toBe("https://api.stripe.com/v1/refunds");
    expect(url.searchParams.getAll("payment_intent")).toEqual(["pi_1&limit=1 2"]);
    expect(url.searchParams.getAll("limit")).toEqual(["100"]);
  });

  it("R15 only GETs, with no body and no idempotency key: it never re-sends for proof", async () => {
    const fetch = listing(page([other()], true), page([other()]));
    await read(fetch, 30 * MINUTE);

    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(init?.method).toBe("GET");
      expect(init?.body).toBeUndefined();
      expect(Object.keys(init?.headers ?? {}).sort()).toEqual(["Authorization", "Stripe-Version"]);
    }
  });

  it("is found through the optional port guard", () => {
    expect(isRefundOutcomeReader(provider(vi.fn<HttpFetch>(), 0))).toBe(true);
  });
});
