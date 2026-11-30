import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const fetchMock = vi.fn();
const api = await import("./runtime-api");
/** The real `AbortSignal.timeout`, captured BEFORE any spy replaces it (a spy that calls itself recurses). */
const realTimeout = AbortSignal.timeout.bind(AbortSignal);

/** A fetch that never answers on its own but honours the caller's AbortSignal, like the real one. */
function hangingFetch(): void {
  fetchMock.mockImplementation(
    (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal;
        if (signal === undefined || signal === null) return; // no limit: hangs for good
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("storefront → runtime calls never wait forever", () => {
  it("reads carry an 8 s limit", async () => {
    expect.hasAssertions();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: "cs-1" })));

    await api.getCheckoutSession("cs-1", "guest-1");

    expect(timeout).toHaveBeenCalledWith(8_000);
    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("completing the order and opening its payment carry a 15 s limit", async () => {
    expect.hasAssertions();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({})));

    await api.completeCheckout("cs-1", "guest-1", "idem-1");
    await api.initiateCheckoutPayment("cs-1", "guest-1", "pay-1");

    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([15_000, 15_000]);
    for (const [, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("every other write has a limit too", async () => {
    expect.hasAssertions();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(new Response(JSON.stringify({})));

    await api.setCheckoutContact("cs-1", "guest-1", "a@b.co");

    expect(timeout).toHaveBeenCalledWith(15_000);
  });

  it("a hung complete gives up as a network failure (status 0), which the action maps to 'network'", async () => {
    expect.hasAssertions();
    // The real limits are seconds long; shorten them, keeping everything else (the abort, the catch).
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    hangingFetch();

    const result = await api.completeCheckout("cs-1", "guest-1", "idem-1");

    expect(result).toEqual({ status: 0, body: null });
  });

  it("a hung payment and a hung read give up the same way", async () => {
    expect.hasAssertions();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    hangingFetch();

    expect(await api.initiateCheckoutPayment("cs-1", "guest-1", "pay-1")).toEqual({
      status: 0,
      body: null,
    });
    expect(await api.getCheckoutSession("cs-1", "guest-1")).toEqual({ status: 0, body: null });
  });

  it("a real (short) timeout aborts a request that never answers", async () => {
    expect.hasAssertions();
    const signals: AbortSignal[] = [];
    let abortedAtStart: boolean | undefined;
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(25));
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init.signal as AbortSignal;
          signals.push(signal);
          abortedAtStart = signal.aborted;
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );

    const result = await api.completeCheckout("cs-1", "guest-1", "idem-1");

    expect(result).toEqual({ status: 0, body: null });
    // The fetch really started, with a live signal, and that signal is what ended it.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(abortedAtStart).toBe(false);
    expect(signals[0]?.aborted).toBe(true);
    expect((signals[0]?.reason as { name?: string }).name).toBe("TimeoutError");
  });
});

/** Headers arrive at once; the body then stalls until the caller's signal aborts it, like a real socket. */
function stalledBody(status: number, partial = ""): void {
  fetchMock.mockImplementation((_url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (partial !== "") controller.enqueue(new TextEncoder().encode(partial));
        signal.addEventListener("abort", () => controller.error(signal.reason));
      },
    });
    return Promise.resolve(new Response(stream, { status }));
  });
}

describe("a response whose body stalls after the headers (timeout during the body read)", () => {
  beforeEach(() => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(25));
  });

  it("a POST is a network failure (status 0), never a success with an empty body", async () => {
    expect.hasAssertions();
    stalledBody(200, '{"id":"cs');

    expect(await api.completeCheckout("cs-1", "guest-1", "idem-1")).toEqual({
      status: 0,
      body: null,
    });
    expect(await api.setCheckoutContact("cs-1", "guest-1", "a@b.co")).toEqual({
      status: 0,
      body: null,
    });
    expect(await api.initiateCheckoutPayment("cs-1", "guest-1", "pay-1")).toEqual({
      status: 0,
      body: null,
    });
  });

  it("a stalled error body is a network failure too, not a bare 4xx/5xx status", async () => {
    expect.hasAssertions();
    stalledBody(502);

    expect(await api.completeCheckout("cs-1", "guest-1", "idem-1")).toEqual({
      status: 0,
      body: null,
    });
  });

  it("a GET read is a network failure as well", async () => {
    expect.hasAssertions();
    stalledBody(200, '{"id":');

    expect(await api.getCheckoutSession("cs-1", "guest-1")).toEqual({ status: 0, body: null });
  });
});

describe("empty and non-JSON bodies that are tolerated on purpose", () => {
  it("a 204 with no body keeps its status and a null body", async () => {
    expect.hasAssertions();
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    expect(await api.setCheckoutContact("cs-1", "guest-1", "a@b.co")).toEqual({
      status: 204,
      body: null,
    });
  });

  it("a proxy's HTML error page keeps its status and a null body", async () => {
    expect.hasAssertions();
    fetchMock.mockResolvedValue(new Response("<html>Bad Gateway</html>", { status: 502 }));

    expect(await api.completeCheckout("cs-1", "guest-1", "idem-1")).toEqual({
      status: 502,
      body: null,
    });
  });
});

describe("the payment call carries its attempt key", () => {
  it("sends the key as the Idempotency-Key header, so a retry replays the first answer", async () => {
    expect.hasAssertions();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({})));

    await api.initiateCheckoutPayment("cs-1", "guest-1", "pay-key-1");

    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toBe("pay-key-1");
  });
});
