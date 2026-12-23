import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { cookiesMock, jwtVerifyMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  jwtVerifyMock: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: jwtVerifyMock,
}));

const { currentTenantRef, getAdminApi, mutateAdminApi, postAdminApiForBytes } =
  await import("./client");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  cookiesMock.mockResolvedValue({ get: () => undefined });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("mutateAdminApi", () => {
  it("surfaces the carrier error code from a 409 envelope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(409, {
          code: "CARRIER_CREDENTIALS_REJECTED",
          message: "rejected",
        }),
      ),
    );
    const result = await mutateAdminApi(
      "/api/v1/shipping/carriers/bosta",
      { method: "PUT" },
      isRecord,
    );
    expect(result).toMatchObject({ outcome: "conflict", code: "CARRIER_CREDENTIALS_REJECTED" });
  });

  it("keeps the HTTP status on an error answer (a 503 is read by status, not by wording)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(503, { message: "x" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/x", { method: "POST" }, isRecord);

    expect(result).toMatchObject({ outcome: "error", status: 503 });
  });

  it("maps a 201 with a valid body to ok", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, { id: "product-1" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi(
      "/api/v1/products",
      { method: "POST", body: { sku: "SKU-1" } },
      isRecord,
    );

    expect(result).toEqual({ outcome: "ok", data: { id: "product-1" } });
  });

  it("maps a 422 with fields to invalid, preserving the fields", async () => {
    const envelope = {
      code: "VALIDATION",
      message: "Invalid input",
      retryable: false,
      fields: [{ field: "sku", message: "must not be empty" }],
    };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(422, envelope));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/products", { method: "POST", body: {} }, isRecord);

    expect(result).toEqual({
      outcome: "invalid",
      message: "Invalid input",
      fields: [{ field: "sku", message: "must not be empty" }],
      code: "VALIDATION",
    });
  });

  it("treats a missing or malformed fields array as empty, never crashes", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(422, { code: "VALIDATION", message: "bad" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/products", { method: "POST", body: {} }, isRecord);

    expect(result).toEqual({ outcome: "invalid", message: "bad", fields: [], code: "VALIDATION" });
  });

  it("maps a 409 to conflict, using the API's own message", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(409, { code: "CONFLICT", message: "already in flight" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi(
      "/api/v1/products/p1",
      { method: "POST", body: {} },
      isRecord,
    );

    expect(result).toEqual({ outcome: "conflict", message: "already in flight", code: "CONFLICT" });
  });

  it("maps a 401 to unauthorized", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(401, { code: "UNAUTHENTICATED" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/products", { method: "POST" }, isRecord);
    expect(result).toEqual({ outcome: "unauthorized" });
  });

  it("maps a 403 to forbidden", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(403, { code: "FORBIDDEN" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/products", { method: "POST" }, isRecord);
    expect(result).toEqual({ outcome: "forbidden" });
  });

  it("maps a 404 to not_found", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(404, { code: "NOT_FOUND" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/products/p1", { method: "DELETE" }, isRecord);
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("maps a thrown fetch to the error outcome instead of throwing", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/products", { method: "POST" }, isRecord);
    expect(result).toEqual({ outcome: "error", message: "ECONNREFUSED" });
  });

  it("sends the idempotency-key header when idempotencyKey is present", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, { id: "1" }));
    vi.stubGlobal("fetch", fetchMock);

    await mutateAdminApi(
      "/api/v1/products",
      { method: "POST", body: {}, idempotencyKey: "key-1" },
      isRecord,
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe("key-1");
  });

  it("does not send the idempotency-key header when idempotencyKey is absent", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(201, { id: "1" }));
    vi.stubGlobal("fetch", fetchMock);

    await mutateAdminApi("/api/v1/products", { method: "POST", body: {} }, isRecord);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBeUndefined();
  });

  it("maps a 2xx whose body fails isValid to the error outcome", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, "not an object"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await mutateAdminApi("/api/v1/products", { method: "POST" }, isRecord);
    expect(result.outcome).toBe("error");
  });
});

describe("getAdminApi error branch carries status and code (Wave 1c)", () => {
  beforeEach(() => {
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
  });

  it("503 + {code:UNAVAILABLE} -> error with status 503 and code UNAVAILABLE", async () => {
    expect.hasAssertions();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(503, { code: "UNAVAILABLE", message: "needs db" })),
    );

    const result = await getAdminApi("/api/v1/x", isRecord);

    expect(result).toEqual({
      outcome: "error",
      message: "Admin API responded with status 503",
      status: 503,
      code: "UNAVAILABLE",
    });
  });

  it("500 without a code -> status 500 and no code key", async () => {
    expect.hasAssertions();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, { message: "boom" })));

    const result = await getAdminApi("/api/v1/x", isRecord);

    expect(result).toEqual({
      outcome: "error",
      message: "Admin API responded with status 500",
      status: 500,
    });
    expect(result).not.toHaveProperty("code");
  });

  it("a network failure carries neither status nor code", async () => {
    expect.hasAssertions();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("socket hang up")));

    const result = await getAdminApi("/api/v1/x", isRecord);

    expect(result).toEqual({ outcome: "error", message: "socket hang up" });
    expect(result).not.toHaveProperty("status");
    expect(result).not.toHaveProperty("code");
  });

  it("a malformed (non-JSON) error body keeps only the status", async () => {
    expect.hasAssertions();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("<html>bad gateway</html>", { status: 502 })),
    );

    const result = await getAdminApi("/api/v1/x", isRecord);

    expect(result).toEqual({
      outcome: "error",
      message: "Admin API responded with status 502",
      status: 502,
    });
  });

  it("a non-string code is ignored", async () => {
    expect.hasAssertions();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(503, { code: 7 })));

    const result = await getAdminApi("/api/v1/x", isRecord);

    expect(result).toMatchObject({ outcome: "error", status: 503 });
    expect(result).not.toHaveProperty("code");
  });

  it("401/403 and 404 keep their dedicated outcomes", async () => {
    expect.hasAssertions();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, {})));
    expect(await getAdminApi("/api/v1/x", isRecord)).toEqual({ outcome: "unauthorized" });
    // A 403 stays exactly `unauthorized` for every caller that does not opt in.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(403, {})));
    expect(await getAdminApi("/api/v1/x", isRecord)).toEqual({ outcome: "unauthorized" });
    // ...and says it was a 403 for one that does (the owner-only pages); a 401 never does.
    expect(await getAdminApi("/api/v1/x", isRecord, { reportForbidden: true })).toEqual({
      outcome: "unauthorized",
      status: 403,
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, {})));
    expect(await getAdminApi("/api/v1/x", isRecord, { reportForbidden: true })).toEqual({
      outcome: "unauthorized",
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(404, {})));
    expect(await getAdminApi("/api/v1/x", isRecord)).toEqual({ outcome: "not_found" });
  });
});

describe("postAdminApiForBytes", () => {
  it("returns the response bytes on 200", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array([37, 80, 68, 70])));
    vi.stubGlobal("fetch", fetchMock);
    const result = await postAdminApiForBytes("/api/v1/shipments/awb", { orderIds: ["a"] }, 1000);
    expect(result).toEqual({ outcome: "ok", bytes: new Uint8Array([37, 80, 68, 70]) });
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ orderIds: ["a"] }));
  });

  it("maps 409 to conflict with the order numbers and code", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(409, { code: "AWB_NOT_AVAILABLE", orderNumbers: ["1001", 5, "1002"] }),
        ),
    );
    expect(await postAdminApiForBytes("/x", {})).toEqual({
      outcome: "conflict",
      code: "AWB_NOT_AVAILABLE",
      orderNumbers: ["1001", "1002"],
    });
  });

  it("maps 401/403, 404, other statuses and network failures", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 403 })));
    expect(await postAdminApiForBytes("/x", {})).toEqual({ outcome: "unauthorized" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    expect(await postAdminApiForBytes("/x", {})).toEqual({ outcome: "not_found" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 500 })));
    expect(await postAdminApiForBytes("/x", {})).toMatchObject({ outcome: "error" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
    expect(await postAdminApiForBytes("/x", {})).toEqual({ outcome: "error", message: "down" });
  });
});

describe("ADMIN_API_TOKEN fallback", () => {
  it("is used only when there is no session cookie at all", async () => {
    vi.stubEnv("ADMIN_API_TOKEN", "server-token");
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await getAdminApi("/api/v1/products", isRecord);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["authorization"]).toBe("Bearer server-token");
  });

  it("is NOT used when a session cookie is present but invalid or expired", async () => {
    vi.stubEnv("ADMIN_API_TOKEN", "server-token");
    cookiesMock.mockResolvedValue({ get: () => ({ value: "expired-session-jwt" }) });
    jwtVerifyMock.mockRejectedValue(new Error("JWTExpired"));
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(401, {}));
    vi.stubGlobal("fetch", fetchMock);

    const read = await getAdminApi("/api/v1/products", isRecord);
    const write = await mutateAdminApi("/api/v1/products", { method: "POST", body: {} }, isRecord);

    expect(read).toEqual({ outcome: "unauthorized" });
    expect(write).toEqual({ outcome: "unauthorized" });
    for (const call of fetchMock.mock.calls as [string, RequestInit][]) {
      expect((call[1].headers as Record<string, string>)["authorization"]).toBeUndefined();
    }
  });
});

describe("session tenant", () => {
  function sessionAs(payload: Record<string, unknown>): void {
    cookiesMock.mockResolvedValue({ get: () => ({ value: "staff-session-jwt" }) });
    jwtVerifyMock.mockResolvedValue({ payload: { sub: "identity-1", kind: "staff", ...payload } });
  }

  it("sends the session's store as x-tenant-id and resolves currentTenantRef to it", async () => {
    vi.stubEnv("TENANT_DEFAULT_ID", "shop-a");
    sessionAs({ tenant_id: "shop-b" });
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await getAdminApi("/api/v1/products", isRecord);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["x-tenant-id"]).toBe("shop-b");
    expect(headers["authorization"]).toBe("Bearer staff-session-jwt");
    expect(await currentTenantRef()).toBe("shop-b");
  });

  it("falls back to TENANT_DEFAULT_ID when there is no session", async () => {
    vi.stubEnv("TENANT_DEFAULT_ID", "shop-a");
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await getAdminApi("/api/v1/products", isRecord);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)["x-tenant-id"]).toBe("shop-a");
    expect(await currentTenantRef()).toBe("shop-a");
  });

  it("falls back to TENANT_DEFAULT_ID when the session token has no tenant_id claim", async () => {
    vi.stubEnv("TENANT_DEFAULT_ID", "shop-a");
    sessionAs({});
    expect(await currentTenantRef()).toBe("shop-a");
  });
});

describe("two error envelopes, and the opt-in 401 code (Wave 1e)", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("a plain 401 stays exactly `unauthorized`, whatever the body says", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(401, { code: "INVALID_PASSWORD", message: "no" })),
    );
    expect(await mutateAdminApi("/api/v1/x", { method: "POST" }, isRecord)).toEqual({
      outcome: "unauthorized",
    });
  });

  it("readCodeOn401 reports the flat code, and the nested one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(401, { code: "INVALID_PASSWORD" })),
    );
    expect(
      await mutateAdminApi("/api/v1/x", { method: "POST", readCodeOn401: true }, isRecord),
    ).toEqual({ outcome: "unauthorized", code: "INVALID_PASSWORD" });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse(401, { error: { code: "INVALID_CODE", message: "x" } })),
    );
    expect(
      await mutateAdminApi("/api/v1/x", { method: "POST", readCodeOn401: true }, isRecord),
    ).toEqual({ outcome: "unauthorized", code: "INVALID_CODE" });
  });

  it("readCodeOn401 on a 401 with no usable code adds no code key", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, { code: 7 })));
    const result = await mutateAdminApi(
      "/api/v1/x",
      { method: "POST", readCodeOn401: true },
      isRecord,
    );
    expect(result).toEqual({ outcome: "unauthorized" });
  });

  it("a flat code still wins over a nested one", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(409, { code: "FLAT", message: "m", error: { code: "NESTED" } }),
        ),
    );
    expect(await mutateAdminApi("/api/v1/x", { method: "POST" }, isRecord)).toEqual({
      outcome: "conflict",
      message: "m",
      code: "FLAT",
    });
  });

  it("a nested code is read on 409, 422 and other errors", async () => {
    for (const [status, outcome] of [
      [409, "conflict"],
      [422, "invalid"],
      [503, "error"],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(jsonResponse(status, { error: { code: "NESTED", message: "m" } })),
      );
      expect(await mutateAdminApi("/api/v1/x", { method: "POST" }, isRecord)).toMatchObject({
        outcome,
        code: "NESTED",
      });
    }
  });

  it("getAdminApi reads a nested code too, and 403/404 are untouched", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(503, { error: { code: "NOT_CONFIGURED" } })),
    );
    expect(await getAdminApi("/api/v1/x", isRecord)).toMatchObject({
      outcome: "error",
      status: 503,
      code: "NOT_CONFIGURED",
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(403, { error: { code: "X" } })));
    expect(await mutateAdminApi("/api/v1/x", { method: "POST" }, isRecord)).toEqual({
      outcome: "forbidden",
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(404, { error: { code: "X" } })));
    expect(await mutateAdminApi("/api/v1/x", { method: "POST" }, isRecord)).toEqual({
      outcome: "not_found",
    });
  });
});

describe("mutateAdminApi error details (additive, wave 3b-1b-3)", () => {
  async function write(status: number, body: unknown) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, body)));
    return mutateAdminApi("/api/v1/returns", { method: "POST", body: {} }, isRecord);
  }

  it("carries the envelope's details on a conflict", async () => {
    const details = { currentVersion: 4 };
    expect(await write(409, { code: "RETURN_STALE", message: "stale", details })).toEqual({
      outcome: "conflict",
      message: "stale",
      code: "RETURN_STALE",
      details,
    });
  });

  it("carries the envelope's details on a 422", async () => {
    const details = { lines: [] };
    expect(await write(422, { code: "RETURN_LINE_INVALID", message: "bad", details })).toEqual({
      outcome: "invalid",
      message: "bad",
      fields: [],
      code: "RETURN_LINE_INVALID",
      details,
    });
  });

  it("adds no details key when the envelope has none", async () => {
    expect(Object.keys(await write(409, { code: "X", message: "no" }))).not.toContain("details");
    expect(Object.keys(await write(422, { code: "X", message: "no" }))).not.toContain("details");
  });
});
