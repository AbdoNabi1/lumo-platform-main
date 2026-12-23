import { beforeEach, describe, expect, it } from "vitest";
import {
  HARNESS_LINE_A,
  HARNESS_LINE_B,
  HARNESS_RETURN,
  HARNESS_STAFF,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import { InspectItems } from "./inspect-items.use-case";
import { MarkReturnReceived } from "./mark-return-received.use-case";
import { RejectItems } from "./reject-items.use-case";

/**
 * The HTTP facade always supplies `principal.id`, but the use cases are the invariant boundary: a missing or blank actor
 * must be refused BEFORE a replay is answered and BEFORE any write, and a refused call changes nothing.
 */
const BAD_ACTORS: ReadonlyArray<readonly [string, unknown]> = [
  ["absent", undefined],
  ["null", null],
  ["empty", ""],
  ["whitespace", "   "],
  ["tab/newline", "\t\n"],
  ["non-string", 7],
];

const base = { tenantId: HARNESS_TENANT, returnId: HARNESS_RETURN };

async function observed(h: ReturnType<typeof lifecycleHarness>) {
  const stored = await h.load();
  return {
    version: stored.version,
    status: stored.status.value,
    attempts: stored.attempts.length,
    inspections: stored.inspections.length,
    receipt: stored.storedReceiptEvidence,
    decision: stored.storedDecision,
    outbox: h.outboxTypes().length,
    notified: h.notified.length,
  };
}

describe("an authenticated actor is required at the use-case boundary", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  describe("MarkReturnReceived", () => {
    for (const [name, actorId] of BAD_ACTORS) {
      it(`${name} actor: refused on a fresh receipt and on an exact replay, nothing changes`, async () => {
        const h = lifecycleHarness();
        await h.seed("rma_generated");
        const useCase = new MarkReturnReceived(h.deps);

        const untouched = await observed(h);
        const fresh = await useCase.execute({ ...base, actorId: actorId as string });
        expect(fresh.ok).toBe(false);
        if (!fresh.ok) expect(fresh.error.code).toBe("VALIDATION");
        expect(await observed(h)).toEqual(untouched);
        expect(untouched.status).toBe("rma_generated");
        expect((await h.load()).receipt).toBeUndefined();

        // a valid receipt, then the SAME facts with a bad actor: still a refusal, never a "replay"
        expect(await useCase.execute({ ...base, actorId: HARNESS_STAFF, note: "n" })).toMatchObject(
          {
            ok: true,
            value: { duplicate: false },
          },
        );
        const before = await observed(h);
        const replay = await useCase.execute({ ...base, actorId: actorId as string, note: "n" });
        expect(replay.ok).toBe(false);
        if (!replay.ok) expect(replay.error.code).toBe("VALIDATION");
        expect(await observed(h)).toEqual(before);
      });
    }
  });

  describe("InspectItems", () => {
    const line = (actorId: unknown) => ({
      ...base,
      itemRef: HARNESS_LINE_A,
      passed: true,
      confirmedQuantity: 2,
      actorId: actorId as string,
    });
    for (const [name, actorId] of BAD_ACTORS) {
      it(`${name} actor: refused on a fresh inspection and on an exact replay, nothing changes`, async () => {
        const h = lifecycleHarness();
        await h.seed("package_received");
        const useCase = new InspectItems(h.deps);

        const before = await observed(h);
        const fresh = await useCase.execute(line(actorId));
        expect(fresh.ok).toBe(false);
        if (!fresh.ok) expect(fresh.error.code).toBe("VALIDATION");
        expect(await observed(h)).toEqual(before);

        expect(await useCase.execute(line(HARNESS_STAFF))).toMatchObject({
          ok: true,
          value: { changed: true },
        });
        const recorded = await observed(h);
        const replay = await useCase.execute(line(actorId));
        expect(replay.ok).toBe(false);
        if (!replay.ok) expect(replay.error.code).toBe("VALIDATION");
        expect(await observed(h)).toEqual(recorded);
        // the valid exact replay is still answered, before any stale-version refusal
        expect(await useCase.execute({ ...line(HARNESS_STAFF), expectedVersion: 1 })).toMatchObject(
          { ok: true, value: { changed: false } },
        );
      });
    }
  });

  describe("RejectItems", () => {
    for (const [name, actorId] of BAD_ACTORS) {
      it(`${name} actor: refused on a fresh rejection and on an exact replay, nothing changes`, async () => {
        const h = lifecycleHarness();
        await h.seed("inspection_completed");
        const useCase = new RejectItems(h.deps);

        const before = await observed(h);
        const fresh = await useCase.execute({ ...base, actorId: actorId as string, note: "n" });
        expect(fresh.ok).toBe(false);
        if (!fresh.ok) expect(fresh.error.code).toBe("VALIDATION");
        expect(await observed(h)).toEqual(before);
        expect((await h.load()).status.value).toBe("inspection_completed");
        expect((await h.load()).rejection).toBeUndefined();

        expect(await useCase.execute({ ...base, actorId: HARNESS_STAFF, note: "n" })).toMatchObject(
          {
            ok: true,
            value: { status: "items_rejected" },
          },
        );
        const rejected = await observed(h);
        expect((await h.load()).rejection?.actorId).toBe(HARNESS_STAFF);
        const replay = await useCase.execute({ ...base, actorId: actorId as string, note: "n" });
        expect(replay.ok).toBe(false);
        if (!replay.ok) expect(replay.error.code).toBe("VALIDATION");
        expect(await observed(h)).toEqual(rejected);
        // the valid exact replay is still answered, before any stale-version refusal
        expect(
          await useCase.execute({ ...base, actorId: HARNESS_STAFF, note: "n", expectedVersion: 1 }),
        ).toMatchObject({ ok: true, value: { status: "items_rejected" } });
        expect(await observed(h)).toEqual(rejected);
      });
    }

    it("a stray decision.reject key in a non-rejected state is NOT a recorded rejection: it replays nothing, and a real rejection overwrites it", async () => {
      const h = lifecycleHarness();
      const stray = {
        reject: { actorId: "someone", decidedAt: "2026-07-01T00:00:00.000Z", note: "n" },
      };
      await h.seedLegacy("inspection_completed", { decision: stray });
      const loaded = await h.load();
      expect(loaded.rejection?.note).toBe("n"); // the key is well-formed...
      expect(loaded.isRejectionReplay("n")).toBe(false); // ...but there is no rejected state behind it

      const before = await observed(h);
      const result = await new RejectItems(h.deps).execute({
        ...base,
        actorId: HARNESS_STAFF,
        note: "n",
        expectedVersion: before.version,
      });
      expect(result).toMatchObject({ ok: true, value: { status: "items_rejected" } });
      const stored = await h.load();
      expect(stored.version).toBe(before.version + 1);
      expect(stored.rejection?.actorId).toBe(HARNESS_STAFF);
      expect(stored.attempts.some((a) => a.kind === "accept" && a.outcome === "failed")).toBe(true);
    });

    it("a stray key also never replays in another non-rejected status (and is not read there as a rejection state)", async () => {
      const h = lifecycleHarness();
      const stray = {
        reject: { actorId: "someone", decidedAt: "2026-07-01T00:00:00.000Z" },
      };
      await h.seedLegacy("package_received", { decision: stray });
      const before = await observed(h);
      const result = await new RejectItems(h.deps).execute({ ...base, actorId: HARNESS_STAFF });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("BUSINESS_RULE");
      expect(await observed(h)).toEqual(before);
    });

    it("a recorded rejection still replays after the return was closed (the failed accept attempt proves it happened)", async () => {
      const h = lifecycleHarness();
      await h.seed("inspection_completed");
      const useCase = new RejectItems(h.deps);
      await useCase.execute({ ...base, actorId: HARNESS_STAFF, note: "n" });
      const closed = await h.load();
      closed.close(h.ids.generate(), h.clock.now());
      await h.repository.save(closed, HARNESS_TENANT);
      const before = await observed(h);
      expect(before.status).toBe("closed");
      expect(await useCase.execute({ ...base, actorId: HARNESS_STAFF, note: "n" })).toMatchObject({
        ok: true,
        value: { status: "closed" },
      });
      expect(await observed(h)).toEqual(before);
    });
  });

  it("covers both lines of the harness return (guard against an accidentally vacuous fixture)", () => {
    expect(HARNESS_LINE_A).not.toBe(HARNESS_LINE_B);
  });
});
