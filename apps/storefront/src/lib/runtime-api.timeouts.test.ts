import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const fetchMock = vi.fn();
const api = await import("./runtime-api");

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
    await api.initiateCheckoutPayment("cs-1", "guest-1");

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

    expect(await api.initiateCheckoutPayment("cs-1", "guest-1")).toEqual({
      status: 0,
      body: null,
    });
    expect(await api.getCheckoutSession("cs-1", "guest-1")).toEqual({ status: 0, body: null });
  });

  it("a real (short) timeout aborts a request that never answers", async () => {
    expect.hasAssertions();
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() =>
      AbortSignal.timeout.call(AbortSignal, 1),
    );
    hangingFetch();

    expect(await api.completeCheckout("cs-1", "guest-1", "idem-1")).toEqual({
      status: 0,
      body: null,
    });
  });
});
