import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MutationResult } from "@/lib/api/client";
import type { BulkProductOutcome } from "@/lib/products/bulk-status";

const api = vi.hoisted(() => ({
  fetchProduct: vi.fn(),
  publishProduct: vi.fn(),
  unpublishProduct: vi.fn(),
  archiveProduct: vi.fn(),
}));
const session = vi.hoisted(() => ({ readSession: vi.fn() }));
const revalidatePath = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/products", () => api);
vi.mock("@/lib/api/brands", () => ({ fetchBrandsPage: vi.fn(), createBrand: vi.fn() }));
vi.mock("@/lib/api/inventory", () => ({
  fetchWarehouses: vi.fn(),
  registerWarehouse: vi.fn(),
  receiveStock: vi.fn(),
  adjustStock: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));
vi.mock("@/lib/auth/session", () => ({
  readSession: session.readSession,
  highestRole: (roles: readonly string[]) =>
    (["admin", "operator", "viewer"] as const).find((role) => roles.includes(role)),
}));

const { runBulkProductStatusAction } = await import("./actions");
const { en } = await import("@/messages/en");

const reasons = en.productsList.bulk.reasons;

const ok: MutationResult<unknown> = { outcome: "ok", data: {} };

function current(statuses: Readonly<Record<string, string>>): void {
  api.fetchProduct.mockImplementation((id: string) => {
    const status = statuses[id];
    return Promise.resolve(
      status === undefined
        ? { outcome: "not_found" }
        : { outcome: "ok", product: { id, status, variants: [] } },
    );
  });
}

function resultsOf(result: Awaited<ReturnType<typeof runBulkProductStatusAction>>) {
  expect(result.status).toBe("ok");
  return result.status === "ok" ? result.results : [];
}

function outcomeOf(results: readonly BulkProductOutcome[], id: string): BulkProductOutcome {
  const found = results.find((entry) => entry.id === id);
  expect(found, `a result for ${id}`).toBeDefined();
  return found as BulkProductOutcome;
}

beforeEach(() => {
  expect.hasAssertions();
  for (const fn of Object.values(api)) fn.mockReset();
  api.publishProduct.mockResolvedValue(ok);
  api.unpublishProduct.mockResolvedValue(ok);
  api.archiveProduct.mockResolvedValue(ok);
  session.readSession.mockReset().mockResolvedValue({ roles: ["admin"] });
  revalidatePath.mockReset();
});

describe("runBulkProductStatusAction (R17)", () => {
  it("replays a frozen publish attempt without re-reading the changed status", async () => {
    current({ a: "published" });
    const attempt = { id: "a", from: "draft", transition: "publish", key: "op-1" };
    const result = await runBulkProductStatusAction({
      target: "active",
      ids: ["a"],
      attempts: [attempt],
    });
    expect(result.status).toBe("ok");
    expect(api.publishProduct).toHaveBeenCalledWith("a", "op-1");
    expect(api.fetchProduct).not.toHaveBeenCalled();
  });
  it("says whether a replay's refusal proves the earlier attempt did not apply", async () => {
    const attempt = (id: string) => ({ id, from: "draft", transition: "publish", key: `op-${id}` });
    const refusals: Readonly<Record<string, MutationResult<unknown>>> = {
      a: { outcome: "forbidden" },
      b: { outcome: "unauthorized" },
      c: { outcome: "invalid", message: "bad", fields: [] },
      d: { outcome: "not_found" },
      e: { outcome: "conflict", code: "BUSINESS_RULE", message: "rule" },
    };
    api.publishProduct.mockImplementation((id: string) =>
      Promise.resolve(refusals[id] ?? { outcome: "error", message: "x" }),
    );
    const results = resultsOf(
      await runBulkProductStatusAction({
        target: "active",
        ids: ["a", "b", "c", "d", "e"],
        attempts: ["a", "b", "c", "d", "e"].map(attempt),
      }),
    );
    expect(
      results.map((entry) => [entry.id, "provesNoEffect" in entry && entry.provesNoEffect]),
    ).toEqual([
      ["a", false],
      ["b", false],
      ["c", false],
      ["d", true],
      ["e", true],
    ]);
  });
  it("Set as draft over 3 ids → 3 unpublish calls with distinct keys, per-id results", async () => {
    current({ a: "published", b: "unlisted", c: "published" });

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "draft", ids: ["a", "b", "c"] }),
    );

    expect(api.unpublishProduct.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c"]);
    const keys = api.unpublishProduct.mock.calls.map(([, key]) => key as string);
    expect(new Set(keys).size).toBe(3);
    expect(results).toEqual([
      { id: "a", outcome: "saved", from: "published", to: "draft" },
      { id: "b", outcome: "saved", from: "unlisted", to: "draft" },
      { id: "c", outcome: "saved", from: "published", to: "draft" },
    ]);
    expect(api.publishProduct).not.toHaveBeenCalled();
    expect(api.archiveProduct).not.toHaveBeenCalled();
  });

  it("Set as active publishes drafts, unlisted and scheduled products", async () => {
    current({ a: "draft", b: "unlisted", c: "scheduled" });

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "active", ids: ["a", "b", "c"] }),
    );

    expect(api.publishProduct.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c"]);
    expect(results.map((entry) => entry.outcome)).toEqual(["saved", "saved", "saved"]);
  });

  it("Archive archives every non-archived status", async () => {
    current({ a: "draft", b: "published", c: "unlisted", d: "scheduled" });

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "archived", ids: ["a", "b", "c", "d"] }),
    );

    expect(api.archiveProduct.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c", "d"]);
    expect(results.map((entry) => entry.outcome)).toEqual(["saved", "saved", "saved", "saved"]);
  });

  it("same-status → noop (no API write) but only after the permission check", async () => {
    current({ a: "draft" });

    const results = resultsOf(await runBulkProductStatusAction({ target: "draft", ids: ["a"] }));

    expect(results).toEqual([{ id: "a", outcome: "noop" }]);
    expect(api.publishProduct).not.toHaveBeenCalled();
    expect(api.unpublishProduct).not.toHaveBeenCalled();
    expect(api.archiveProduct).not.toHaveBeenCalled();

    session.readSession.mockResolvedValue({ roles: ["viewer"] });
    api.fetchProduct.mockClear();
    const denied = await runBulkProductStatusAction({ target: "draft", ids: ["a"] });
    expect(denied).toEqual({ status: "forbidden", message: en.productsList.bulk.server.forbidden });
    expect(api.fetchProduct).not.toHaveBeenCalled();
  });

  it("explains scheduled-to-draft separately from archived restoration", async () => {
    current({ s: "scheduled", x: "archived" });

    const toDraft = resultsOf(
      await runBulkProductStatusAction({ target: "draft", ids: ["s", "x"] }),
    );
    const toActive = resultsOf(await runBulkProductStatusAction({ target: "active", ids: ["x"] }));

    expect(outcomeOf(toDraft, "s")).toEqual({
      id: "s",
      outcome: "refused",
      message: "Scheduled products can't be set to draft yet",
    });
    expect(outcomeOf(toDraft, "x")).toMatchObject({
      outcome: "refused",
      message: reasons.restoreUnavailable,
    });
    expect(outcomeOf(toActive, "x")).toMatchObject({
      outcome: "refused",
      message: reasons.restoreUnavailable,
    });
    expect(api.publishProduct).not.toHaveBeenCalled();
    expect(api.unpublishProduct).not.toHaveBeenCalled();
  });

  it("archived → archived is a noop", async () => {
    current({ x: "archived" });
    expect(resultsOf(await runBulkProductStatusAction({ target: "archived", ids: ["x"] }))).toEqual(
      [{ id: "x", outcome: "noop" }],
    );
  });

  it("archive target needs products:update, active/draft need products:publish; viewer → forbidden with no call and no noop", async () => {
    current({ a: "draft" });
    session.readSession.mockResolvedValue({ roles: ["viewer"] });

    for (const target of ["active", "draft", "archived"] as const) {
      const result = await runBulkProductStatusAction({ target, ids: ["a"] });
      expect(result).toEqual({
        status: "forbidden",
        message: en.productsList.bulk.server.forbidden,
      });
    }
    session.readSession.mockResolvedValue(null);
    expect((await runBulkProductStatusAction({ target: "draft", ids: ["a"] })).status).toBe(
      "forbidden",
    );
    session.readSession.mockResolvedValue({ roles: ["stranger"] });
    expect((await runBulkProductStatusAction({ target: "archived", ids: ["a"] })).status).toBe(
      "forbidden",
    );

    expect(api.fetchProduct).not.toHaveBeenCalled();
    expect(api.publishProduct).not.toHaveBeenCalled();
    expect(api.unpublishProduct).not.toHaveBeenCalled();
    expect(api.archiveProduct).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("current status is read server-side per id, never trusted from the client", async () => {
    current({ a: "published" });

    // a client-sent status is an unknown field: rejected before anything runs
    const sent = await runBulkProductStatusAction({
      target: "active",
      ids: ["a"],
      status: "draft",
    });
    expect(sent.status).toBe("invalid");
    expect(api.fetchProduct).not.toHaveBeenCalled();

    const real = resultsOf(await runBulkProductStatusAction({ target: "active", ids: ["a"] }));
    expect(api.fetchProduct).toHaveBeenCalledTimes(1);
    expect(api.fetchProduct).toHaveBeenCalledWith("a");
    // published → active is a noop because the SERVER saw "published"
    expect(real).toEqual([{ id: "a", outcome: "noop" }]);
    expect(api.publishProduct).not.toHaveBeenCalled();
  });

  it("a failing id → refused/unknown while others are saved", async () => {
    current({ a: "draft", b: "draft", c: "draft", d: "draft" });
    api.publishProduct.mockImplementation((id: string) => {
      if (id === "b") return Promise.resolve({ outcome: "invalid", message: "x", fields: [] });
      if (id === "c") return Promise.resolve({ outcome: "forbidden" });
      if (id === "d")
        return Promise.resolve({ outcome: "conflict", message: "busy", code: "BUSINESS_RULE" });
      return Promise.resolve(ok);
    });

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "active", ids: ["a", "b", "c", "d"] }),
    );

    expect(outcomeOf(results, "a").outcome).toBe("saved");
    expect(outcomeOf(results, "b")).toEqual({
      id: "b",
      outcome: "refused",
      message: reasons.invalid,
      provesNoEffect: false,
    });
    expect(outcomeOf(results, "c")).toEqual({
      id: "c",
      outcome: "refused",
      message: reasons.forbidden,
      provesNoEffect: false,
    });
    expect(outcomeOf(results, "d")).toEqual({
      id: "d",
      outcome: "refused",
      message: reasons.blocked,
      provesNoEffect: expect.any(Boolean),
    });
  });

  it("missing product → refused not-found; unreadable product → unknown", async () => {
    api.fetchProduct.mockImplementation((id: string) =>
      Promise.resolve(
        id === "gone" ? { outcome: "not_found" } : { outcome: "error", message: "boom" },
      ),
    );

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "active", ids: ["gone", "flaky"] }),
    );

    expect(outcomeOf(results, "gone")).toEqual({
      id: "gone",
      outcome: "refused",
      message: reasons.notFound,
    });
    expect(outcomeOf(results, "flaky")).toEqual({
      id: "flaky",
      outcome: "unknown",
      message: reasons.unknown,
    });
    expect(api.publishProduct).not.toHaveBeenCalled();
  });

  it("network/5xx/in-flight CONFLICT → unknown (never saved, never refused)", async () => {
    current({ a: "draft", b: "draft", c: "draft", d: "draft" });
    api.publishProduct.mockImplementation((id: string) => {
      if (id === "a") return Promise.resolve({ outcome: "error", message: "timeout" });
      if (id === "b")
        return Promise.resolve({ outcome: "error", message: "bad gateway", status: 502 });
      if (id === "c")
        return Promise.resolve({ outcome: "conflict", message: "in flight", code: "CONFLICT" });
      return Promise.reject(new Error("socket hang up"));
    });

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "active", ids: ["a", "b", "c", "d"] }),
    );

    expect(results.map((entry) => entry.outcome)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
    for (const entry of results) {
      expect(entry).toMatchObject({ message: reasons.unknown });
    }
  });

  it("revalidates /products and each /products/<id> after every API-reaching call including errors", async () => {
    current({ a: "draft", b: "draft" });
    api.publishProduct.mockImplementation((id: string) =>
      Promise.resolve(id === "a" ? { outcome: "error", message: "timeout" } : ok),
    );

    await runBulkProductStatusAction({ target: "active", ids: ["a", "b"] });

    const paths = revalidatePath.mock.calls.map(([path]) => path as string);
    expect(paths).toEqual(["/products", "/products/a", "/products/b"]);
  });

  it("invalid input → invalid and no API call, nothing revalidated", async () => {
    for (const input of [
      null,
      {},
      { target: "restore", ids: ["a"] },
      { target: "draft", ids: [] },
      { target: "draft", ids: [1] },
    ]) {
      expect(await runBulkProductStatusAction(input)).toEqual({
        status: "invalid",
        message: en.productsList.bulk.server.invalid,
      });
    }
    const tooMany = Array.from({ length: 51 }, (_, index) => `p${index}`);
    expect((await runBulkProductStatusAction({ target: "draft", ids: tooMany })).status).toBe(
      "invalid",
    );

    expect(api.fetchProduct).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("de-duplicates ids: a doubled id is one call", async () => {
    current({ a: "draft" });

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "active", ids: ["a", "a"] }),
    );

    expect(results).toHaveLength(1);
    expect(api.publishProduct).toHaveBeenCalledTimes(1);
  });

  it("only saved and noop ids leave the selection: the result carries a class for every id", async () => {
    current({ a: "draft", b: "published", c: "archived" });
    api.publishProduct.mockImplementation((id: string) =>
      Promise.resolve(id === "a" ? { outcome: "error", message: "timeout" } : ok),
    );

    const results = resultsOf(
      await runBulkProductStatusAction({ target: "active", ids: ["a", "b", "c"] }),
    );

    const leaving = results.filter(
      (entry) => entry.outcome === "saved" || entry.outcome === "noop",
    );
    const staying = results.filter(
      (entry) => entry.outcome === "refused" || entry.outcome === "unknown",
    );
    expect(leaving.map((entry) => entry.id)).toEqual(["b"]);
    expect(staying.map((entry) => entry.id)).toEqual(["a", "c"]);
  });
});
