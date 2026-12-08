import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchJsonWithTimeout, fetchWithTimeout } from "./fetch-with-timeout";

beforeEach(() => {
  expect.hasAssertions();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("times out while reading an unfinished response body", async () => {
  const stream = new ReadableStream<Uint8Array>({ start() {} });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream)));
  const pending = fetchJsonWithTimeout("https://runtime.test/slow-body", {}, 1_000);
  const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(1_000);
  await assertion;
});

describe("fetchWithTimeout", () => {
  it("returns the response and passes the caller's init plus an abort signal", async () => {
    const response = new Response("ok");
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchWithTimeout("https://runtime.test/x", { method: "POST" });

    expect(result).toBe(response);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://runtime.test/x");
    expect(init.method).toBe("POST");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts the request after timeoutMs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      ),
    );

    const pending = fetchWithTimeout("https://runtime.test/slow", {}, 1_000);
    const assertion = expect(pending).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });

  it("does not abort a request that answers in time, and clears its timer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("fast")));

    await fetchWithTimeout("https://runtime.test/fast", {}, 1_000);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses an 8 second default when no timeout is given", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }),
    );

    void fetchWithTimeout("https://runtime.test/default");
    await vi.advanceTimersByTimeAsync(7_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
  });
});
