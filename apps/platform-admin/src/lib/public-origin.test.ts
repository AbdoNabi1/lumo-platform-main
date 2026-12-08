import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publicOrigin } from "./public-origin";

/**
 * Behind Railway's proxy a Next standalone server reports `request.nextUrl.origin` as the address it
 * bound to (`https://localhost:8080` with a correct Host and X-Forwarded-* on the request), so every
 * redirect built from it pointed at an address the browser cannot reach.
 */
function req(headers: Record<string, string>, internalOrigin = "https://localhost:8080") {
  return { headers: new Headers(headers), nextUrl: { origin: internalOrigin } };
}

beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("publicOrigin", () => {
  it("builds the origin from the forwarded host and proto, not the internal bind address", () => {
    expect(
      publicOrigin(
        req({ "x-forwarded-host": "platform.example.com", "x-forwarded-proto": "https" }),
      ),
    ).toBe("https://platform.example.com");
  });

  it("prefers x-forwarded-host over host", () => {
    expect(
      publicOrigin(
        req({
          host: "internal:8080",
          "x-forwarded-host": "platform.example.com",
          "x-forwarded-proto": "https",
        }),
      ),
    ).toBe("https://platform.example.com");
  });

  it("falls back to host when there is no x-forwarded-host", () => {
    expect(publicOrigin(req({ host: "platform.example.com", "x-forwarded-proto": "https" }))).toBe(
      "https://platform.example.com",
    );
  });

  it("uses only the first value of a comma-separated forwarded header", () => {
    expect(
      publicOrigin(
        req({
          "x-forwarded-host": "platform.example.com, proxy.internal",
          "x-forwarded-proto": "https, http",
        }),
      ),
    ).toBe("https://platform.example.com");
  });

  it("keeps a port that is part of the public host", () => {
    expect(publicOrigin(req({ host: "localhost:3300", "x-forwarded-proto": "http" }))).toBe(
      "http://localhost:3300",
    );
  });

  it("defaults to https for a non-localhost host with no forwarded proto", () => {
    expect(publicOrigin(req({ host: "platform.example.com" }))).toBe(
      "https://platform.example.com",
    );
  });

  it("defaults to http for localhost with no forwarded proto", () => {
    expect(publicOrigin(req({ host: "localhost:3300" }))).toBe("http://localhost:3300");
  });

  it("ignores a forwarded proto that is neither http nor https", () => {
    expect(
      publicOrigin(req({ host: "platform.example.com", "x-forwarded-proto": "javascript" })),
    ).toBe("https://platform.example.com");
  });

  it("falls back to nextUrl.origin when the host header is not a plain host[:port]", () => {
    expect(publicOrigin(req({ host: "evil.example/../x" }))).toBe("https://localhost:8080");
    expect(publicOrigin(req({ host: "a@evil.example" }))).toBe("https://localhost:8080");
  });

  it("falls back to nextUrl.origin when no host header exists", () => {
    expect(publicOrigin(req({}))).toBe("https://localhost:8080");
  });

  it("PLATFORM_ADMIN_ORIGIN wins over every header, trailing slash removed", () => {
    vi.stubEnv("PLATFORM_ADMIN_ORIGIN", "https://platform.pinned.example/");
    expect(
      publicOrigin(req({ "x-forwarded-host": "attacker.example", "x-forwarded-proto": "https" })),
    ).toBe("https://platform.pinned.example");
  });

  it("ignores a blank PLATFORM_ADMIN_ORIGIN", () => {
    vi.stubEnv("PLATFORM_ADMIN_ORIGIN", "");
    expect(publicOrigin(req({ host: "platform.example.com" }))).toBe(
      "https://platform.example.com",
    );
  });
});
