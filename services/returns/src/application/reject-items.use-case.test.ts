import { beforeEach, describe, expect, it } from "vitest";
import type { ReturnRefusalError } from "../domain/errors";
import {
  HARNESS_RETURN,
  HARNESS_STAFF,
  HARNESS_STAFF_2,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import { RejectItems } from "./reject-items.use-case";

const base = { tenantId: HARNESS_TENANT, returnId: HARNESS_RETURN, actorId: HARNESS_STAFF };

describe("RejectItems", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("rejects the inspected items with the actor, the time and the note, announces it, and moves no stock", async () => {
    const h = lifecycleHarness();
    await h.seed("inspection_completed");
    const result = await new RejectItems(h.deps).execute({
      ...base,
      note: "  damaged beyond repair ",
    });
    expect(result).toMatchObject({
      ok: true,
      value: { status: "items_rejected", version: 2 },
    });
    const stored = await h.load();
    expect(stored.rejection?.actorId).toBe(HARNESS_STAFF);
    expect(stored.rejection?.note).toBe("damaged beyond repair");
    expect(stored.attempts.at(-1)).toMatchObject({ kind: "accept", outcome: "failed" });
    expect(stored.items.every((line) => line.disposition === undefined)).toBe(true);
    expect(h.notified).toEqual(["items_rejected"]);
    expect(h.outboxTypes()).toContain("returns.items.rejected");
  });

  it("an exact repeat is a 200 that writes nothing, even with a stale expectedVersion", async () => {
    const h = lifecycleHarness();
    await h.seed("inspection_completed");
    const useCase = new RejectItems(h.deps);
    await useCase.execute({ ...base, note: "n", expectedVersion: 1 });
    const events = h.outboxTypes().length;
    h.notified.length = 0;

    const replay = await useCase.execute({
      ...base,
      actorId: HARNESS_STAFF_2,
      note: "n",
      expectedVersion: 1,
    });
    expect(replay).toMatchObject({ ok: true, value: { status: "items_rejected", version: 2 } });
    expect((await h.load()).version).toBe(2);
    expect((await h.load()).rejection?.actorId).toBe(HARNESS_STAFF);
    expect(h.outboxTypes()).toHaveLength(events);
    expect(h.notified).toEqual([]);
  });

  it("a repeat with another note is the generic 409 and a stale NEW rejection is RETURN_STALE", async () => {
    const h = lifecycleHarness();
    await h.seed("inspection_completed");
    const useCase = new RejectItems(h.deps);
    const stale = await useCase.execute({ ...base, note: "n", expectedVersion: 7 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect((stale.error as ReturnRefusalError).refusalCode).toBe("RETURN_STALE");
      expect((stale.error as ReturnRefusalError).details).toEqual({
        currentVersion: 1,
        currentStatus: "inspection_completed",
      });
    }
    expect((await h.load()).status.value).toBe("inspection_completed");

    await useCase.execute({ ...base, note: "n" });
    const other = await useCase.execute({ ...base, note: "something else" });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe("BUSINESS_RULE");
    expect((await h.load()).rejection?.note).toBe("n");
  });

  it("invents no evidence: a bypassed return with no receipt and no inspection can still be rejected, and stays without either", async () => {
    const h = lifecycleHarness();
    await h.seedLegacy("inspection_completed");
    const result = await new RejectItems(h.deps).execute({ ...base });
    expect(result).toMatchObject({ ok: true, value: { status: "items_rejected" } });
    const stored = await h.load();
    expect(stored.receipt).toBeUndefined();
    expect(stored.inspections).toHaveLength(0);
    expect(stored.rejection?.note).toBeUndefined();
  });

  it("refuses an unknown return, any status but inspection_completed, and a blank or over-long note", async () => {
    const h = lifecycleHarness();
    const useCase = new RejectItems(h.deps);
    const missing = await useCase.execute({
      ...base,
      returnId: "00000000-0000-4000-8000-0000000000ff",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("NOT_FOUND");

    await h.seed("package_received");
    const early = await useCase.execute(base);
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.error.code).toBe("BUSINESS_RULE");

    const ready = lifecycleHarness();
    await ready.seed("inspection_completed");
    for (const input of [
      { ...base, note: "  " },
      { ...base, note: "x".repeat(501) },
      { ...base, actorId: " " },
    ]) {
      const result = await new RejectItems(ready.deps).execute(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("VALIDATION");
    }
    expect((await ready.load()).status.value).toBe("inspection_completed");
  });
});
