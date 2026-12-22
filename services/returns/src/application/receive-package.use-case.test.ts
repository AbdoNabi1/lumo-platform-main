import { beforeEach, describe, expect, it } from "vitest";
import {
  HARNESS_RETURN,
  HARNESS_STAFF,
  HARNESS_STAFF_2,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import type { ShippingPort } from "./ports";
import { ReceivePackage } from "./return-lifecycle.use-cases";

const input = {
  tenantId: HARNESS_TENANT,
  returnId: HARNESS_RETURN,
  actorId: HARNESS_STAFF,
  source: "warehouse-1",
  callbackId: "cb-1",
};

describe("ReceivePackage (legacy /receive: an unverified staff receipt)", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("never forges manual evidence: the receipt is a legacy staff receipt carrying the caller's strings, however they are spelled", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const result = await new ReceivePackage(h.deps).execute({
      ...input,
      source: "manual",
      callbackId: "manual_receipt",
    });
    expect(result).toMatchObject({
      ok: true,
      value: { status: "package_received", duplicate: false },
    });
    const receipt = (await h.load()).receipt;
    expect(receipt?.toStored()).toMatchObject({
      kind: "legacy_staff_receipt",
      actorId: HARNESS_STAFF,
      source: "manual",
      callbackId: "manual_receipt",
    });
    expect(receipt?.isManual).toBe(false);
    expect(receipt?.attestedFor).toBeUndefined();
  });

  it("dedups in its own namespace: an exact replay is a 200 duplicate that rewrites nothing, a manual receipt attempt never counts as a callback", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const useCase = new ReceivePackage(h.deps);
    await useCase.execute(input);
    const stored = await h.load();
    expect(stored.attempts.find((a) => a.kind === "warehouse_callback")?.reference).toBe(
      'legacy_staff_v2|["warehouse-1","cb-1"]',
    );
    const replay = await useCase.execute({ ...input, actorId: HARNESS_STAFF_2 });
    expect(replay).toMatchObject({ ok: true, value: { duplicate: true } });
    const after = await h.load();
    expect(after.version).toBe(stored.version);
    expect(after.receipt?.actorId).toBe(HARNESS_STAFF);

    expect(after.legacyCallbackState("warehouse-1", "cb-1")).toBe("replayed");
    expect(after.legacyCallbackState("manual", HARNESS_RETURN)).toBe("none");
  });

  it("two DIFFERENT callbacks whose raw concatenation is the same string are two callbacks, not a replay", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const useCase = new ReceivePackage(h.deps);
    const first = await useCase.execute({ ...input, source: "a:b", callbackId: "c" });
    expect(first).toMatchObject({ ok: true, value: { duplicate: false } });
    const stored = await h.load();
    // same raw text, other tuple: refused as a state problem (already received), never answered as a duplicate
    for (const [source, callbackId] of [
      ["a", "b:c"],
      ["legacy_staff:a:b", "c"],
    ] as const) {
      const other = await useCase.execute({ ...input, source, callbackId });
      expect(other.ok, `${source}/${callbackId}`).toBe(false);
      if (!other.ok) expect(other.error.code).toBe("BUSINESS_RULE");
    }
    expect((await h.load()).version).toBe(stored.version);
    const exact = await useCase.execute({ ...input, source: "a:b", callbackId: "c" });
    expect(exact).toMatchObject({ ok: true, value: { duplicate: true } });
  });

  it("answers an exact replay as a duplicate after the staff upgraded the legacy receipt to a manual one", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    await new ReceivePackage(h.deps).execute(input);
    const upgraded = await h.load();
    expect(
      upgraded.markReceived({ actorId: HARNESS_STAFF_2 }, h.ids.generate(), h.clock.now()),
    ).toBe("reattested");
    await h.repository.save(upgraded, HARNESS_TENANT);
    const version = (await h.load()).version;
    const replay = await new ReceivePackage(h.deps).execute(input);
    expect(replay).toMatchObject({ ok: true, value: { duplicate: true } });
    expect((await h.load()).version).toBe(version);
    expect((await h.load()).receipt?.isManual).toBe(true);
  });

  it("refuses a request that an ambiguous genuinely pre-wave attempt could be, without a write", async () => {
    const h = lifecycleHarness();
    await h.seedLegacy("rma_generated", { callbackReferences: ["a:b:c"] });
    const useCase = new ReceivePackage(h.deps);
    for (const [source, callbackId] of [
      ["a", "b:c"],
      ["a:b", "c"],
    ] as const) {
      const result = await useCase.execute({ ...input, source, callbackId });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatchObject({ refusalCode: "RETURN_REVIEW_REQUIRED" });
    }
    const unrelated = await useCase.execute({
      ...input,
      source: "warehouse-1",
      callbackId: "cb-1",
    });
    expect(unrelated).toMatchObject({ ok: true, value: { duplicate: false } });
  });

  it("recognises a real old-format row: the pre-wave `source:callbackId` attempt is a duplicate of its exact pair", async () => {
    const h = lifecycleHarness();
    await h.seedLegacy("package_received", {
      legacyReceipt: true,
      callbackReferences: ["warehouse-1:cb-1"],
    });
    const before = await h.load();
    const replay = await new ReceivePackage(h.deps).execute(input);
    expect(replay).toMatchObject({ ok: true, value: { duplicate: true } });
    expect((await h.load()).version).toBe(before.version);
    expect((await h.load()).attempts).toHaveLength(before.attempts.length);
  });

  describe("pre-wave keys that start with the new namespace are still OLD keys (seeded exactly as the old code wrote them)", () => {
    const observed = async (h: ReturnType<typeof lifecycleHarness>) => {
      const stored = await h.load();
      return {
        version: stored.version,
        status: stored.status.value,
        attempts: stored.attempts.map((a) => [a.kind, a.reference]),
        receipt: stored.storedReceiptEvidence,
        outbox: h.outboxTypes().length,
        notified: h.notified.length,
      };
    };

    it("`legacy_staff_v2:cb-1` is the exact pre-wave key of (legacy_staff_v2, cb-1): one colon, a genuine duplicate that writes nothing", async () => {
      const h = lifecycleHarness();
      await h.seedLegacy("package_received", {
        legacyReceipt: true,
        callbackReferences: ["legacy_staff_v2:cb-1"],
      });
      const before = await observed(h);
      const replay = await new ReceivePackage(h.deps).execute({
        ...input,
        source: "legacy_staff_v2",
        callbackId: "cb-1",
      });
      expect(replay).toMatchObject({ ok: true, value: { duplicate: true } });
      expect(await observed(h)).toEqual(before);
    });

    it("`legacy_staff_v2:a:b` has two splits: BOTH are refused for review, with nothing written", async () => {
      const h = lifecycleHarness();
      await h.seedLegacy("package_received", {
        legacyReceipt: true,
        callbackReferences: ["legacy_staff_v2:a:b"],
      });
      const before = await observed(h);
      const useCase = new ReceivePackage(h.deps);
      for (const [source, callbackId] of [
        ["legacy_staff_v2", "a:b"],
        ["legacy_staff_v2:a", "b"],
      ] as const) {
        const result = await useCase.execute({ ...input, source, callbackId });
        expect(result.ok, `${source}/${callbackId}`).toBe(false);
        if (!result.ok) {
          expect(result.error).toMatchObject({ refusalCode: "RETURN_REVIEW_REQUIRED" });
          expect((result.error as { details?: unknown }).details).toMatchObject({
            reasons: [{ code: "LEGACY_CALLBACK_AMBIGUOUS" }],
          });
        }
        expect(await observed(h)).toEqual(before);
      }
    });

    it('`legacy_staff_v2:["a","b"]` is the old key of (legacy_staff_v2, ["a","b"]) and is NOT a duplicate of the unrelated (a, b)', async () => {
      const key = 'legacy_staff_v2:["a","b"]';
      const replayHarness = lifecycleHarness();
      await replayHarness.seedLegacy("package_received", {
        legacyReceipt: true,
        callbackReferences: [key],
      });
      const before = await observed(replayHarness);
      expect(
        await new ReceivePackage(replayHarness.deps).execute({
          ...input,
          source: "legacy_staff_v2",
          callbackId: '["a","b"]',
        }),
      ).toMatchObject({ ok: true, value: { duplicate: true } });
      expect(await observed(replayHarness)).toEqual(before);

      // the unrelated tuple is a NEW callback: received, recorded as such, never answered as a duplicate
      const fresh = lifecycleHarness();
      await fresh.seedLegacy("rma_generated", { callbackReferences: [key] });
      const result = await new ReceivePackage(fresh.deps).execute({
        ...input,
        source: "a",
        callbackId: "b",
      });
      expect(result).toMatchObject({
        ok: true,
        value: { duplicate: false, status: "package_received" },
      });
      const stored = await fresh.load();
      expect(stored.attempts.map((a) => a.reference)).toContain('legacy_staff_v2|["a","b"]');
      expect(stored.attempts.map((a) => a.reference)).toContain(key);
    });
  });

  it("new pairs holding colons and literal backslash-u text are distinct callbacks, before and after the manual upgrade", async () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ["a:b", "c"],
      ["a", "b:c"],
      ["a\\u003ab", "c"],
      ["a", "b\\u003ac"],
    ];
    for (const [stored, ...others] of pairs.map(
      (pair, i, all) => [pair, ...all.filter((_, j) => j !== i)] as const,
    )) {
      const h = lifecycleHarness();
      await h.seed("rma_generated");
      const useCase = new ReceivePackage(h.deps);
      expect(
        await useCase.execute({ ...input, source: stored[0], callbackId: stored[1] }),
      ).toMatchObject({ ok: true, value: { duplicate: false } });

      const probe = async (label: string) => {
        const before = (await h.load()).version;
        expect(
          await useCase.execute({ ...input, source: stored[0], callbackId: stored[1] }),
          `${label} exact`,
        ).toMatchObject({ ok: true, value: { duplicate: true } });
        for (const other of others) {
          const result = await useCase.execute({
            ...input,
            source: other[0],
            callbackId: other[1],
          });
          // a different pair is never a duplicate: it is refused as a state problem (already received)
          expect(result.ok, `${label} ${stored} vs ${other}`).toBe(false);
          if (!result.ok) expect(result.error.code).toBe("BUSINESS_RULE");
        }
        expect((await h.load()).version, label).toBe(before);
      };
      await probe("before upgrade");
      const upgraded = await h.load();
      expect(
        upgraded.markReceived({ actorId: HARNESS_STAFF_2 }, h.ids.generate(), h.clock.now()),
      ).toBe("reattested");
      await h.repository.save(upgraded, HARNESS_TENANT);
      await probe("after upgrade");
    }
  });

  it("refuses a receipt that conflicts with the status before any attempt is recorded", async () => {
    const h = lifecycleHarness();
    await h.seedLegacy("rma_generated", { legacyReceipt: true });
    const result = await new ReceivePackage(h.deps).execute(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("BUSINESS_RULE");
    const stored = await h.load();
    expect(stored.status.value).toBe("rma_generated");
    expect(stored.attempts).toHaveLength(0);
    expect(stored.receipt?.kind).toBe("legacy_staff_receipt");
    expect(h.notified).toEqual([]);
  });

  it("with no ShippingPort wired it claims no verification; a wired port that refuses blocks the receipt and writes nothing", async () => {
    const h = lifecycleHarness();
    await h.seed("rma_generated");
    const unverified = await new ReceivePackage(h.deps).execute(input);
    expect(unverified.ok).toBe(true);

    const refused = lifecycleHarness();
    await refused.seed("rma_generated");
    const calls: string[] = [];
    const shippingPort: ShippingPort = {
      verifyReturnShipment: (orderRef) => {
        calls.push(orderRef);
        return Promise.resolve(false);
      },
    };
    const result = await new ReceivePackage({ ...refused.deps, shippingPort }).execute(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("VALIDATION");
    expect(calls).toHaveLength(1);
    const stored = await refused.load();
    expect(stored.status.value).toBe("rma_generated");
    expect(stored.receipt).toBeUndefined();
  });

  it("is refused from any status but rma_generated, for a blank source, callback or actor, and for an unknown return", async () => {
    const h = lifecycleHarness();
    await h.seed("package_received");
    const useCase = new ReceivePackage(h.deps);
    const wrongStatus = await useCase.execute({ ...input, callbackId: "cb-other" });
    expect(wrongStatus.ok).toBe(false);
    if (!wrongStatus.ok) expect(wrongStatus.error.code).toBe("BUSINESS_RULE");
    // the legacy route never re-attests: the manual receipt stays exactly as recorded
    expect((await h.load()).receipt?.kind).toBe("manual_receipt");

    for (const bad of [
      { ...input, source: " " },
      { ...input, callbackId: "" },
      { ...input, actorId: "" },
    ]) {
      const result = await useCase.execute(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("VALIDATION");
    }
    const missing = await useCase.execute({
      ...input,
      returnId: "00000000-0000-4000-8000-0000000000ff",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("NOT_FOUND");
  });
});
