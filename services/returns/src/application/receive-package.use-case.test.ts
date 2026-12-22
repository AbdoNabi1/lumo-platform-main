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
      'legacy_staff_v2:["warehouse-1","cb-1"]',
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
