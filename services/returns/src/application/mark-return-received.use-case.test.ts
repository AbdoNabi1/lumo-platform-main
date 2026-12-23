import { beforeEach, describe, expect, it } from "vitest";
import { ReturnRefusalError } from "../domain/errors";
import {
  HARNESS_RETURN,
  HARNESS_STAFF,
  HARNESS_STAFF_2,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import { MarkReturnReceived } from "./mark-return-received.use-case";

const base = { tenantId: HARNESS_TENANT, returnId: HARNESS_RETURN, actorId: HARNESS_STAFF };

describe("MarkReturnReceived", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("records the manual receipt with the authenticated actor, moves rma_generated to package_received and announces it once", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const result = await new MarkReturnReceived(h.deps).execute({ ...base, note: "box intact" });
    expect(result).toMatchObject({
      ok: true,
      value: { status: "package_received", duplicate: false, version: 2 },
    });
    const stored = await h.load();
    expect(stored.version).toBe(2);
    expect(stored.receipt?.toStored()).toMatchObject({
      kind: "manual_receipt",
      actorId: HARNESS_STAFF,
      note: "box intact",
    });
    expect(h.notified).toEqual(["package_received"]);
    expect(h.outboxTypes()).toContain("returns.package.received");
  });

  it("replays identical facts as a duplicate without a save, an event or a notification", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const useCase = new MarkReturnReceived(h.deps);
    await useCase.execute({ ...base, note: "n" });
    const events = h.outboxTypes().length;
    h.notified.length = 0;

    const replay = await useCase.execute({ ...base, actorId: HARNESS_STAFF_2, note: " n " });
    expect(replay).toMatchObject({ ok: true, value: { duplicate: true, version: 2 } });
    expect((await h.load()).version).toBe(2);
    expect((await h.load()).receipt?.actorId).toBe(HARNESS_STAFF);
    expect(h.outboxTypes()).toHaveLength(events);
    expect(h.notified).toEqual([]);
  });

  it("conflicts on a changed note and changes nothing", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const useCase = new MarkReturnReceived(h.deps);
    await useCase.execute({ ...base, note: "a" });
    const result = await useCase.execute({ ...base, note: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("BUSINESS_RULE");
    const stored = await h.load();
    expect(stored.version).toBe(2);
    expect(stored.receipt?.note).toBe("a");
  });

  it("answers an exact replay BEFORE refusing a stale expectedVersion, and refuses a stale NEW fact with the current version", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const useCase = new MarkReturnReceived(h.deps);
    await useCase.execute({ ...base, note: "a", expectedVersion: 1 });

    const replay = await useCase.execute({ ...base, note: "a", expectedVersion: 1 });
    expect(replay).toMatchObject({ ok: true, value: { duplicate: true } });

    const stale = await useCase.execute({ ...base, note: "other", expectedVersion: 1 });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error).toBeInstanceOf(ReturnRefusalError);
      expect((stale.error as ReturnRefusalError).refusalCode).toBe("RETURN_STALE");
      expect((stale.error as ReturnRefusalError).details).toEqual({
        currentVersion: 2,
        currentStatus: "package_received",
      });
    }
    expect((await h.load()).receipt?.note).toBe("a");
  });

  it("re-attests a legacy or missing receipt in place: no transition, no status notification, the version still advances", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    // a pre-wave return: the legacy receive wrote a legacy staff receipt
    const legacy = await h.load();
    legacy.receiveLegacy(HARNESS_STAFF, "warehouse-1", "cb-1", h.ids.generate(), h.clock.now());
    await h.repository.save(legacy, HARNESS_TENANT);
    h.notified.length = 0;

    const result = await new MarkReturnReceived(h.deps).execute({
      ...base,
      actorId: HARNESS_STAFF_2,
    });
    expect(result).toMatchObject({
      ok: true,
      value: { status: "package_received", duplicate: false, version: 3 },
    });
    const stored = await h.load();
    expect(stored.receipt?.toStored()).toMatchObject({
      kind: "manual_receipt",
      actorId: HARNESS_STAFF_2,
      attestedFor: "legacy_state",
    });
    expect(h.notified).toEqual([]);
  });

  it("refuses an unknown return (404 NotFound) and a status that cannot receive", async () => {
    const h = lifecycleHarness();
    const useCase = new MarkReturnReceived(h.deps);
    const missing = await useCase.execute({
      ...base,
      returnId: "00000000-0000-4000-8000-0000000000ff",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("NOT_FOUND");

    await h.seed("requested");
    const wrong = await useCase.execute(base);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error.code).toBe("BUSINESS_RULE");
    expect((await h.load()).receipt).toBeUndefined();
  });

  it("refuses a blank actor and a blank or over-long note before writing anything", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const useCase = new MarkReturnReceived(h.deps);
    for (const input of [
      { ...base, actorId: "  " },
      { ...base, note: "   " },
      { ...base, note: "x".repeat(501) },
    ]) {
      const result = await useCase.execute(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("VALIDATION");
    }
    expect((await h.load()).version).toBe(1);
  });
});
