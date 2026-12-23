import { beforeEach, describe, expect, it } from "vitest";
import { ReturnReceipt } from "./return-receipt";

const AT = new Date("2026-07-12T10:00:00.000Z");
const ACTOR = "00000000-0000-4000-8000-000000000011";

describe("ReturnReceipt", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("builds a manual receipt with a trimmed optional note and writes the stored shape", () => {
    const made = ReturnReceipt.manual({ actorId: ACTOR, at: AT, note: "  box opened  " });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value.kind).toBe("manual_receipt");
    expect(made.value.isManual).toBe(true);
    expect(made.value.note).toBe("box opened");
    expect(made.value.toStored()).toEqual({
      kind: "manual_receipt",
      actorId: ACTOR,
      at: "2026-07-12T10:00:00.000Z",
      note: "box opened",
    });
  });

  it("marks a legacy-state re-attestation explicitly and never carries a callback", () => {
    const made = ReturnReceipt.manual({ actorId: ACTOR, at: AT, attestedFor: "legacy_state" });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value.toStored()).toEqual({
      kind: "manual_receipt",
      actorId: ACTOR,
      at: "2026-07-12T10:00:00.000Z",
      attestedFor: "legacy_state",
    });
  });

  it("refuses a blank actor and a blank or over-long note", () => {
    for (const actorId of ["", "   ", "\t\n"]) {
      expect(ReturnReceipt.manual({ actorId, at: AT }).ok).toBe(false);
    }
    const blank = ReturnReceipt.manual({ actorId: ACTOR, at: AT, note: "   " });
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.error.fields[0]?.field).toBe("note");
    expect(ReturnReceipt.manual({ actorId: ACTOR, at: AT, note: "x".repeat(501) }).ok).toBe(false);
    expect(ReturnReceipt.manual({ actorId: ACTOR, at: AT, note: "x".repeat(500) }).ok).toBe(true);
    expect(ReturnReceipt.manual({ actorId: ACTOR, at: new Date(Number.NaN) }).ok).toBe(false);
  });

  it("keeps a legacy staff receipt apart from a manual one and records its callback fields", () => {
    const made = ReturnReceipt.legacyStaff({
      actorId: ACTOR,
      at: AT,
      source: "warehouse-1",
      callbackId: "cb-1",
    });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.value.kind).toBe("legacy_staff_receipt");
    expect(made.value.isManual).toBe(false);
    expect(made.value.toStored()).toEqual({
      kind: "legacy_staff_receipt",
      actorId: ACTOR,
      at: "2026-07-12T10:00:00.000Z",
      source: "warehouse-1",
      callbackId: "cb-1",
    });
    expect(
      ReturnReceipt.legacyStaff({ actorId: ACTOR, at: AT, source: "", callbackId: "x" }).ok,
    ).toBe(false);
    expect(
      ReturnReceipt.legacyStaff({ actorId: ACTOR, at: AT, source: "s", callbackId: " " }).ok,
    ).toBe(false);
  });

  it("round-trips both stored shapes and reads {} as no receipt", () => {
    const empty = ReturnReceipt.fromStored({});
    expect(empty).toEqual({ ok: true, value: undefined });
    for (const stored of [
      { kind: "manual_receipt", actorId: ACTOR, at: AT.toISOString() },
      {
        kind: "manual_receipt",
        actorId: ACTOR,
        at: AT.toISOString(),
        note: "n",
        attestedFor: "legacy_state",
      },
      {
        kind: "legacy_staff_receipt",
        actorId: ACTOR,
        at: AT.toISOString(),
        source: "s",
        callbackId: "c",
      },
    ]) {
      const read = ReturnReceipt.fromStored(stored);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.value?.toStored()).toEqual(stored);
    }
  });

  it("refuses every stored shape that is not exactly a receipt (fail closed, never completed)", () => {
    const base = { kind: "manual_receipt", actorId: ACTOR, at: AT.toISOString() };
    const bad: unknown[] = [
      null,
      "x",
      [],
      { kind: "manual_receipt" },
      { ...base, kind: "carrier_verified" },
      { ...base, actorId: " " },
      { ...base, actorId: 5 },
      { ...base, at: "2026-02-31T10:00:00.000Z" },
      { ...base, at: "0" },
      { ...base, at: 1_784_000_000_000 },
      { ...base, note: 5 },
      { ...base, note: "" },
      { ...base, extra: true },
      { ...base, attestedFor: "anything" },
      { ...base, source: "carrier" },
      { ...base, callbackId: "c" },
      { kind: "legacy_staff_receipt", actorId: ACTOR, at: AT.toISOString() },
      { kind: "legacy_staff_receipt", actorId: ACTOR, at: AT.toISOString(), source: "s" },
      {
        kind: "legacy_staff_receipt",
        actorId: ACTOR,
        at: AT.toISOString(),
        source: "s",
        callbackId: "c",
        attestedFor: "legacy_state",
      },
    ];
    for (const value of bad) {
      expect(ReturnReceipt.fromStored(value).ok, JSON.stringify(value)).toBe(false);
    }
  });

  it("compares manual facts by the trimmed note only", () => {
    const made = ReturnReceipt.manual({ actorId: ACTOR, at: AT, note: "n" });
    if (!made.ok) throw new Error("fixture");
    expect(made.value.hasSameManualFacts("n")).toBe(true);
    expect(made.value.hasSameManualFacts(" n ")).toBe(true);
    expect(made.value.hasSameManualFacts("other")).toBe(false);
    expect(made.value.hasSameManualFacts(undefined)).toBe(false);
    const legacy = ReturnReceipt.legacyStaff({
      actorId: ACTOR,
      at: AT,
      source: "s",
      callbackId: "c",
    });
    if (!legacy.ok) throw new Error("fixture");
    expect(legacy.value.hasSameManualFacts(undefined)).toBe(false);
  });
});
