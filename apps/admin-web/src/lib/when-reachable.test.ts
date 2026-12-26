import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whenReachable } from "./when-reachable";

/** The refresh runs only on this site's own health answer: anything else would become a full page load. */
const refresh = vi.fn();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const answering = (answer: () => Response) => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => answer());
  vi.stubGlobal("fetch", fetch);
  return fetch;
};

describe("whenReachable", () => {
  it("refreshes once on our own answer, asked uncached", async () => {
    const fetch = answering(() => Response.json({ status: "ok" }));
    await whenReachable(refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("/api/healthz", { cache: "no-store", redirect: "error" });
  });

  it.each<[string, () => Response]>([
    ["an empty object", () => Response.json({})],
    ["another status", () => Response.json({ status: "starting" })],
    ["another shape", () => Response.json(["ok"])],
    ["our status with something more", () => Response.json({ status: "ok", service: "not-admin" })],
    ["another success status", () => Response.json({ status: "ok" }, { status: 203 })],
    ["null", () => Response.json(null)],
    ["a login page", () => new Response("<!doctype html><title>Sign in</title>")],
    ["an error that carries our body", () => Response.json({ status: "ok" }, { status: 503 })],
  ])("does not refresh on %s", async (_n, answer) => {
    answering(answer);
    await whenReachable(refresh);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not follow a redirect to something that answers", async () => {
    // as `fetch` does: a redirect is followed unless it was told to fail on one
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.redirect === "error") throw new TypeError("redirected");
      return Response.json({ status: "ok" });
    });
    await whenReachable(refresh);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not refresh when the site cannot be reached", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    await whenReachable(refresh);
    expect(refresh).not.toHaveBeenCalled();
  });
});
