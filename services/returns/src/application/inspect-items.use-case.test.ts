import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConcurrencyError } from "@platform/utils";
import { ReturnRefusalError } from "../domain/errors";
import {
  HARNESS_LINE_A,
  HARNESS_LINE_B,
  HARNESS_RETURN,
  HARNESS_STAFF,
  HARNESS_STAFF_2,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import { InspectItems, type InspectItemsInput } from "./inspect-items.use-case";
import type { TenantScopedUnitOfWork } from "./ports";

const lineA = (extra: Partial<InspectItemsInput> = {}): InspectItemsInput => ({
  tenantId: HARNESS_TENANT,
  returnId: HARNESS_RETURN,
  actorId: HARNESS_STAFF,
  itemRef: HARNESS_LINE_A,
  passed: true,
  confirmedQuantity: 2,
  ...extra,
});
const lineB = (extra: Partial<InspectItemsInput> = {}): InspectItemsInput =>
  lineA({ itemRef: HARNESS_LINE_B, confirmedQuantity: 3, ...extra });

function refusal(result: { ok: boolean; error?: unknown }): ReturnRefusalError {
  if (result.ok || !(result.error instanceof ReturnRefusalError)) throw new Error("not a refusal");
  return result.error;
}

describe("InspectItems", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("records one line with the inspector, the full quantity and the version; the return stays package_received until every line is in", async () => {
    const h = lifecycleHarness();
    await h.seed("package_received");
    const result = await new InspectItems(h.deps).execute(lineA({ note: "ok" }));
    expect(result).toMatchObject({
      ok: true,
      value: { status: "package_received", changed: true, completed: false, version: 2 },
    });
    const entry = (await h.load()).inspections[0];
    expect([entry?.actorId, entry?.confirmedQuantity, entry?.note]).toEqual([
      HARNESS_STAFF,
      2,
      "ok",
    ]);
    expect(h.notified).toEqual([]);
  });

  it("completes the inspection exactly once with the last line and announces it once", async () => {
    const h = lifecycleHarness();
    await h.seed("package_received");
    const useCase = new InspectItems(h.deps);
    await useCase.execute(lineA());
    const last = await useCase.execute(lineB({ passed: false }));
    expect(last).toMatchObject({
      ok: true,
      value: { status: "inspection_completed", completed: true, version: 3 },
    });
    expect(h.notified).toEqual(["inspection_completed"]);
    expect(h.outboxTypes().filter((type) => type === "returns.inspection.completed")).toHaveLength(
      1,
    );
    // a repeat after completion is a replay, not a second completion
    const again = await useCase.execute(lineB({ passed: false }));
    expect(again).toMatchObject({
      ok: true,
      value: { changed: false, completed: false, version: 3 },
    });
    expect(h.outboxTypes().filter((type) => type === "returns.inspection.completed")).toHaveLength(
      1,
    );
  });

  it("two concurrent last inspections: the loser hits the version CAS, is retried on fresh state and exactly ONE completion results", async () => {
    // a unit of work that does NOT serialise (a real database runs these in parallel; the CAS decides)
    const parallel: TenantScopedUnitOfWork = { run: (_tenantId, work) => work(undefined) };
    const h = lifecycleHarness({ unitOfWork: parallel });
    await h.seed("package_received");
    const useCase = new InspectItems(h.deps);

    // pin the retry TRACE (final counts alone would also pass if the two calls simply ran one after the other)
    const trace: string[] = [];
    const read = h.repository.findById.bind(h.repository);
    const write = h.repository.save.bind(h.repository);
    vi.spyOn(h.repository, "findById").mockImplementation(async (id, tenantId) => {
      const found = await read(id, tenantId);
      trace.push(`read:v${found?.version}`);
      return found;
    });
    vi.spyOn(h.repository, "save").mockImplementation(async (returnRequest, tenantId, tx) => {
      try {
        await write(returnRequest, tenantId, tx);
        trace.push("save:ok");
      } catch (error) {
        trace.push(error instanceof ConcurrencyError ? "save:ConcurrencyError" : "save:other");
        throw error;
      }
    });

    const [first, second] = await Promise.all([useCase.execute(lineA()), useCase.execute(lineB())]);
    // both calls read version 1 before either saved; one save won, the other hit the CAS, re-read FRESH (version 2) and won
    expect(trace.filter((entry) => entry === "read:v1")).toHaveLength(2);
    expect(trace.filter((entry) => entry === "save:ConcurrencyError")).toHaveLength(1);
    expect(trace.filter((entry) => entry === "read:v2")).toHaveLength(1);
    expect(trace.filter((entry) => entry === "save:ok")).toHaveLength(2);
    expect(trace.indexOf("save:ConcurrencyError")).toBeLessThan(trace.indexOf("read:v2"));
    expect(trace.lastIndexOf("read:v1")).toBeLessThan(trace.indexOf("save:ConcurrencyError"));
    expect(trace).toHaveLength(6);
    vi.restoreAllMocks();
    expect(first.ok && second.ok).toBe(true);
    const completed = [first, second].filter((r) => r.ok && r.value.completed);
    expect(completed).toHaveLength(1);
    const stored = await h.load();
    expect(stored.status.value).toBe("inspection_completed");
    expect(stored.inspections).toHaveLength(2);
    expect(stored.version).toBe(3);
    expect(h.outboxTypes().filter((type) => type === "returns.inspection.completed")).toHaveLength(
      1,
    );
  });

  it("answers an exact replay BEFORE a stale expectedVersion; a stale NEW fact is RETURN_STALE with the current version", async () => {
    const h = lifecycleHarness();
    await h.seed("package_received");
    const useCase = new InspectItems(h.deps);
    await useCase.execute(lineA({ expectedVersion: 1 }));

    const replay = await useCase.execute(lineA({ expectedVersion: 1 }));
    expect(replay).toMatchObject({ ok: true, value: { changed: false, version: 2 } });

    const stale = refusal(await useCase.execute(lineB({ expectedVersion: 1 })));
    expect(stale.refusalCode).toBe("RETURN_STALE");
    expect(stale.details).toEqual({ currentVersion: 2, currentStatus: "package_received" });
    expect((await h.load()).inspections).toHaveLength(1);

    const fresh = await useCase.execute(lineB({ expectedVersion: 2 }));
    expect(fresh).toMatchObject({ ok: true, value: { completed: true } });
  });

  it("an exact repeat writes nothing; a changed result or note conflicts and names what is stored", async () => {
    const h = lifecycleHarness();
    await h.seed("package_received");
    const useCase = new InspectItems(h.deps);
    await useCase.execute(lineA({ note: "ok" }));
    const repeat = await useCase.execute(lineA({ note: "ok", actorId: HARNESS_STAFF_2 }));
    expect(repeat).toMatchObject({ ok: true, value: { changed: false } });
    expect((await h.load()).version).toBe(2);

    const changed = refusal(await useCase.execute(lineA({ passed: false, note: "ok" })));
    expect(changed.refusalCode).toBe("RETURN_INSPECTION_CONFLICT");
    expect(changed.details).toEqual({
      itemRef: HARNESS_LINE_A,
      stored: { passed: true, note: "ok" },
    });
    const noted = refusal(await useCase.execute(lineA({ note: "different" })));
    expect(noted.refusalCode).toBe("RETURN_INSPECTION_CONFLICT");
    expect((await h.load()).version).toBe(2);
  });

  it("refuses an unknown line, a wrong confirmed quantity, a missing actor and an empty item as 422 validation errors, writing nothing", async () => {
    const h = lifecycleHarness();
    await h.seed("package_received");
    const useCase = new InspectItems(h.deps);
    for (const input of [
      lineA({ itemRef: "00000000-0000-4000-8000-0000000000ee" }),
      lineA({ confirmedQuantity: 1 }),
      lineA({ confirmedQuantity: 3 }),
      lineA({ actorId: "   " }),
      lineA({ itemRef: "" }),
    ]) {
      const result = await useCase.execute(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("VALIDATION");
    }
    expect((await h.load()).version).toBe(1);
  });

  it("re-attests pre-wave inspection entries (no actor, no quantity) and completes an already fully inspected legacy package_received on confirmation", async () => {
    const h = lifecycleHarness();
    await h.seedLegacy("package_received", {
      legacyReceipt: true,
      inspected: [
        { itemRef: HARNESS_LINE_A, passed: true, note: "old" },
        { itemRef: HARNESS_LINE_B, passed: true },
      ],
    });
    const useCase = new InspectItems(h.deps);
    const first = await useCase.execute(lineA());
    expect(first).toMatchObject({ ok: true, value: { changed: true, completed: false } });
    const last = await useCase.execute(lineB());
    expect(last).toMatchObject({
      ok: true,
      value: { completed: true, status: "inspection_completed" },
    });
    const stored = await h.load();
    expect(stored.inspections).toHaveLength(4);
    expect(stored.inspections[0]?.note).toBe("old");
    expect(stored.inspections[0]?.actorId).toBeUndefined();

    // a stored fail is never flipped to pass by the attestation
    const failed = lifecycleHarness();
    await failed.seedLegacy("package_received", {
      inspected: [{ itemRef: HARNESS_LINE_A, passed: false, note: "cracked" }],
    });
    const flip = refusal(await new InspectItems(failed.deps).execute(lineA({ passed: true })));
    expect(flip.refusalCode).toBe("RETURN_INSPECTION_CONFLICT");
    expect(flip.details).toEqual({
      itemRef: HARNESS_LINE_A,
      stored: { passed: false, note: "cracked" },
    });
  });

  it("enters a missing inspection in a bypassed inspection_completed (no transition, no event) and refuses an unknown return", async () => {
    const h = lifecycleHarness();
    await h.seedLegacy("inspection_completed", {
      inspected: [{ itemRef: HARNESS_LINE_A, passed: true }],
    });
    const useCase = new InspectItems(h.deps);
    const entered = await useCase.execute(lineB());
    expect(entered).toMatchObject({
      ok: true,
      value: { changed: true, completed: false, status: "inspection_completed" },
    });
    expect(h.outboxTypes()).toEqual([]);
    expect(h.notified).toEqual([]);

    const missing = await useCase.execute(
      lineA({ returnId: "00000000-0000-4000-8000-0000000000ff" }),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("NOT_FOUND");
  });
});
