import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The completion and payment actions against a fake RUNTIME (the real runtime-api, a fake `fetch`):
 * the fake follows the transport's idempotency rule (`packages/http/src/server.ts` ~571-605) - a
 * finished key replays its answer, a key still running answers 409 CONFLICT "already in flight",
 * and a request the client abandoned keeps running on the server. This is what makes a timeout
 * ambiguous, and what the one-key-per-attempt rule has to survive.
 */
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "morbeh-storefront-guest-session" ? { value: "session-a" } : undefined,
    set: vi.fn(),
    delete: vi.fn(),
  }),
  headers: async () => new Headers(),
}));

const realTimeout = AbortSignal.timeout.bind(AbortSignal);
const actions = await import("./actions");

const KEY = "00000000-0000-4000-8000-000000000001";
const PAY_KEY = "7d1d8c3a-2b7e-4c1f-9a43-1e0f6b2c8d55";

function deferred(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

interface Server {
  orderCreations: number;
  paymentCreations: number;
  completeGate: ReturnType<typeof deferred>;
  paymentGate: ReturnType<typeof deferred>;
  requests: { path: string; key: string | null; body: unknown }[];
  orderRef: string | null;
  /** Replaces the complete route's answer with headers + a stalled body. */
  stallCompleteBody: boolean;
}

function installFakeRuntime(): Server {
  const server: Server = {
    orderCreations: 0,
    paymentCreations: 0,
    completeGate: deferred(),
    paymentGate: deferred(),
    requests: [],
    orderRef: null,
    stallCompleteBody: false,
  };
  const claimed = new Set<string>();
  const replay = new Map<string, { status: number; body: unknown }>();

  /** The transport: replay a finished key, refuse a running one, else claim, run and remember. */
  async function idempotent(
    key: string,
    run: () => Promise<{ status: number; body: unknown }>,
  ): Promise<Response> {
    const known = replay.get(key);
    if (known !== undefined) return json(known.status, known.body);
    if (claimed.has(key)) {
      return json(409, {
        code: "CONFLICT",
        message: "A request with this Idempotency-Key is already in flight",
        retryable: true,
        fields: [],
      });
    }
    claimed.add(key);
    const answer = await run();
    replay.set(key, answer);
    return json(answer.status, answer.body);
  }

  const fetchMock = (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(url).pathname;
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    server.requests.push({ path, key: headers.get("idempotency-key"), body });
    const signal = init.signal as AbortSignal | undefined;

    // The client gives up when its signal aborts; the server work below does NOT stop.
    const deliver = (work: Promise<Response>): Promise<Response> =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        work.then(resolve, reject);
      });

    if (method === "GET" && path.endsWith("/carts/current")) {
      return Promise.resolve(json(200, { cart: null }));
    }
    if (method === "GET" && /\/checkouts\/[^/]+$/.test(path)) {
      return Promise.resolve(json(200, { id: "cs-1", orderRef: server.orderRef }));
    }
    const key = headers.get("idempotency-key");
    if (method === "POST" && path.endsWith("/complete") && key !== null) {
      if (server.stallCompleteBody) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":"cs'));
            signal?.addEventListener("abort", () => controller.error(signal.reason));
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      }
      return deliver(
        idempotent(key, async () => {
          server.orderCreations += 1; // the order-creation call
          await server.completeGate.promise; // ...and the commit after it
          server.orderRef = "order-1";
          return { status: 200, body: { id: "cs-1", orderRef: "order-1" } };
        }),
      );
    }
    if (method === "POST" && path.endsWith("/payment") && key !== null) {
      return deliver(
        idempotent(key, async () => {
          server.paymentCreations += 1; // the intent is opened at the provider
          await server.paymentGate.promise;
          return {
            status: 200,
            body: {
              checkoutSessionId: "cs-1",
              provider: "stripe",
              paymentIntentId: "pi-1",
              status: "requires_action",
              clientHandle: "https://pay.example/hosted/pi-1",
            },
          };
        }),
      );
    }
    return Promise.resolve(json(404, { code: "NOT_FOUND" }));
  };
  vi.stubGlobal("fetch", vi.fn(fetchMock));
  return server;
}

/** Lets the abandoned requests that are still running on the "server" run to their end. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

let server: Server;
beforeEach(() => {
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(30));
  server = installFakeRuntime();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("completeCheckout against a server that is still working after the client timed out", () => {
  it("retry before the server finished: identical key, 'processing', then the replay - exactly one order", async () => {
    expect.hasAssertions();

    const first = await actions.completeCheckout("cs-1", KEY); // the client's 30 ms limit passes
    expect(first).toEqual({ ok: false, reason: "network" });
    expect(await actions.checkCompletion("cs-1")).toEqual({ ok: true, completed: false });

    const retry = await actions.completeCheckout("cs-1", KEY); // same attempt, server still busy
    expect(retry).toEqual({ ok: false, reason: "processing" });

    server.completeGate.open(); // the original request finishes now
    await settle();
    const status = await actions.checkCompletion("cs-1");
    expect(status).toEqual({ ok: true, completed: true, cartCount: 0 });
    const resumed = await actions.completeCheckout("cs-1", KEY); // would-be third click: a replay
    expect(resumed).toEqual({ ok: true, checkoutSessionId: "cs-1", cartCount: 0 });

    // One order in total, whatever the number of attempts.
    expect(server.orderCreations).toBe(1);
    const completions = server.requests.filter((request) => request.path.endsWith("/complete"));
    expect(completions).toHaveLength(3);
    for (const request of completions) {
      expect(request.key).toBe(KEY); // the header key, identical on every attempt
      expect((request.body as { idempotencyKey: string }).idempotencyKey).toBe(KEY); // and the body key
    }
  });

  it("a NEW key (the old, mistaken behaviour) would have created a second order - the fake server shows the difference", async () => {
    expect.hasAssertions();
    await actions.completeCheckout("cs-1", KEY);
    await actions.completeCheckout("cs-1", "9c1f4e2b-6a37-4d0e-b5c8-3a2d1e7f9b00");
    expect(server.orderCreations).toBe(2);
  });

  it("an invalid key never reaches the runtime", async () => {
    expect.hasAssertions();
    expect(await actions.completeCheckout("cs-1", "not-a-uuid")).toEqual({
      ok: false,
      reason: "validation",
    });
    expect(await actions.completeCheckout("cs-1", "")).toEqual({ ok: false, reason: "validation" });
    expect(server.requests).toEqual([]);
  });

  it("headers received and the body stalled: the action reports the network failure, never success", async () => {
    expect.hasAssertions();
    server.stallCompleteBody = true;

    expect(await actions.completeCheckout("cs-1", KEY)).toEqual({ ok: false, reason: "network" });
  });
});

describe("initiatePayment against a server whose first answer was lost", () => {
  it("the first call finishes after the client timeout; the retry (same key) returns the same intent and a usable URL - one payment", async () => {
    expect.hasAssertions();

    const first = await actions.initiatePayment("cs-1", PAY_KEY); // times out client-side
    expect(first).toEqual({ ok: false, reason: "network" });
    const whileOpening = await actions.initiatePayment("cs-1", PAY_KEY);
    expect(whileOpening).toEqual({ ok: false, reason: "processing" });

    server.paymentGate.open(); // the original call opens the intent and records its answer
    await settle();
    const retry = await actions.initiatePayment("cs-1", PAY_KEY);

    expect(retry).toEqual({
      ok: true,
      next: "redirect",
      url: "https://pay.example/hosted/pi-1",
    });
    expect(server.paymentCreations).toBe(1); // never a second payment
    const payments = server.requests.filter((request) => request.path.endsWith("/payment"));
    expect(payments.every((request) => request.key === PAY_KEY)).toBe(true);
  });

  it("an invalid key never reaches the runtime", async () => {
    expect.hasAssertions();
    expect(await actions.initiatePayment("cs-1", "nope")).toEqual({
      ok: false,
      reason: "validation",
    });
    expect(server.requests).toEqual([]);
  });
});
