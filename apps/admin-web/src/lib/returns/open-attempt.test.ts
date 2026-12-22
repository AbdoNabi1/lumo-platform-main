import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { ReturnActionState } from "./action-state";
import { answerMessage, leftAttemptOpen, unconfirmedMessage } from "./open-attempt";
import {
  settlePending,
  type PendingAttempt,
  type PendingScope,
  type PendingStorage,
} from "./pending-operation";

beforeEach(() => {
  expect.hasAssertions();
});

const NOTHING_CHANGED = /nothing (was )?changed|مفيش حاجة اتغيّرت|ماتغيّرش/i;

const error: ReturnActionState = {
  status: "error",
  message: "m",
  fieldErrors: {},
  kind: "refused",
  sent: true,
  pending: "clear_if_new",
};

describe("leftAttemptOpen", () => {
  it("is true for an error that did not remove the record", () => {
    expect(leftAttemptOpen({ status: "kept", shared: false }, error)).toBe(true);
    // a storage that could not be used has removed nothing either
    expect(leftAttemptOpen({ status: "unavailable", shared: false }, error)).toBe(true);
  });

  it("is false once the record is gone, and never for a success", () => {
    expect(leftAttemptOpen({ status: "cleared", shared: false }, error)).toBe(false);
    expect(leftAttemptOpen({ status: "kept", shared: false }, { status: "success" })).toBe(false);
    expect(leftAttemptOpen({ status: "kept", shared: false }, { status: "idle" })).toBe(false);
  });
});

/** Every sentence an answer can be: the guard's own and one per refusal code. */
function sentences(guard: typeof en.returnGuard | typeof ar.returnGuard): [string, string][] {
  return [
    ...Object.entries(guard).filter((e): e is [string, string] => typeof e[1] === "string"),
    ...Object.entries(guard.codes),
  ];
}

describe.each([
  ["English", en.returnGuard],
  ["Arabic", ar.returnGuard],
])("unconfirmedMessage in %s", (_language, copy) => {
  it.each([
    ["create", copy.createUnconfirmed],
    ["decision", copy.attemptUnconfirmed],
  ] as const)("never lets a %s attempt say that nothing changed", (operation, warning) => {
    for (const [key, sentence] of sentences(copy)) {
      if (key === "createUnconfirmed" || key === "attemptUnconfirmed") continue;
      const told = unconfirmedMessage(operation, sentence, copy);
      expect([key, told.endsWith(` ${warning}`)]).toEqual([key, true]);
      expect(told).not.toMatch(NOTHING_CHANGED);
      expect(unconfirmedMessage(operation, told, copy)).toBe(told);
    }
  });

  it("keeps a reason that claims nothing, word for word", () => {
    expect(unconfirmedMessage("create", "Sign in to continue.", copy)).toBe(
      `Sign in to continue. ${copy.createUnconfirmed}`,
    );
  });
});

/* -- T4b commit 0: the warning table ----------------------------------------------------------------------------- */

type ErrorState = Extract<ReturnActionState, { status: "error" }>;
const answer = (overrides: Partial<ErrorState>): ErrorState => ({
  status: "error",
  message: "m",
  fieldErrors: {},
  kind: "refused",
  sent: true,
  pending: "keep",
  ...overrides,
});

const fresh: PendingAttempt = { key: "k", reused: false, start: 1 };
const scope: PendingScope = {
  tenantId: "t",
  principalId: "p",
  orderId: "o",
  returnId: "r",
  operation: "decision",
  lineRef: null,
};

/** A slot holding the hold's key with `starts` starts; `null` = the slot is gone. */
function slot(record: { key: string; starts: number } | null): PendingStorage {
  let raw = record === null ? null : JSON.stringify(record);
  return {
    getItem: () => raw,
    setItem: (_key, value) => void (raw = value),
    removeItem: () => void (raw = null),
  };
}

describe.each([
  ["English", en],
  ["Arabic", ar],
])("what an answer says in %s", (_language, t) => {
  const copy = t.returnGuard;
  const tell = (
    state: ErrorState,
    storage: PendingStorage | null = slot({ key: "k", starts: 1 }),
    operation: "decision" | "create" = "decision",
    hold: PendingAttempt = fresh,
  ): string => answerMessage(operation, state, settlePending(storage, scope, hold, state), copy);

  const PLAIN = [
    ["401", answer({ message: t.formErrors.unauthorized, plain: true })],
    ["403", answer({ message: t.formErrors.forbidden, plain: true })],
    ["404", answer({ message: copy.notFound, plain: true })],
    ["CONCURRENCY", answer({ message: copy.refused, code: "CONCURRENCY", plain: true })],
  ] as const;

  it.each(PLAIN)("says a fresh %s alone, without any earlier attempt", (_n, state) => {
    expect(tell(state)).toBe(state.message);
    expect(tell(state, slot(null))).toBe(state.message);
  });

  it.each(PLAIN)("warns about the earlier attempt when a %s is shared", (_n, state) => {
    for (const told of [
      tell(state, slot({ key: "k", starts: 2 })),
      tell(state, slot({ key: "k", starts: 2 }), "decision", { ...fresh, start: 2, reused: true }),
      tell(state, slot(null), "decision", { ...fresh, reused: true }),
    ]) {
      expect(told.endsWith(copy.attemptUnconfirmed)).toBe(true);
      expect(told).not.toMatch(NOTHING_CHANGED);
    }
    expect(
      tell(state, slot({ key: "k", starts: 2 }), "create").endsWith(copy.createUnconfirmed),
    ).toBe(true);
  });

  it.each([
    ["a lost reply", answer({ kind: "unknown", message: copy.unknownResult })],
    ["no code", answer({ message: copy.refused })],
    [
      "a code under the wrong status",
      answer({ message: copy.codes.RETURN_STALE, code: "RETURN_STALE" }),
    ],
  ])("says check first, and no earlier attempt, for %s on a sole start", (_n, state) => {
    for (const operation of ["decision", "create"] as const) {
      const told = tell(state, undefined, operation);
      const check = operation === "create" ? copy.checkListFirst : copy.checkFirst;
      expect(told === copy.unknownResult || told.endsWith(` ${check}`)).toBe(true);
      expect(told).not.toMatch(NOTHING_CHANGED);
      expect(told).not.toContain(copy.attemptUnconfirmed);
      expect(told).not.toContain(copy.createUnconfirmed);
    }
  });

  it("says check first when the storage cannot settle even a listed refusal", () => {
    const state = answer({
      message: copy.codes.RETURN_STALE,
      code: "RETURN_STALE",
      pending: "clear_if_new",
    });
    expect(tell(state, null)).toBe(`${copy.reasons.RETURN_STALE} ${copy.checkFirst}`);
  });

  it("leaves a settled refusal as it is, whatever it claims", () => {
    const state = answer({
      message: copy.codes.RETURN_STALE,
      pending: "clear_if_new",
    });
    expect(tell(state)).toBe(state.message);
    const blocked = answer({ message: copy.staleVersion, sent: false, kind: "blocked" });
    expect(tell(blocked)).toBe(copy.staleVersion);
    // a slot someone else replaced is not proof of another start
    expect(tell(state, slot({ key: "other", starts: 3 }))).toBe(state.message);
  });

  it("says a final accept conflict as it is, shared or not, and invents no other decision", () => {
    const state = answer({
      message: copy.codes.RETURN_DECISION_CONFLICT,
      code: "RETURN_DECISION_CONFLICT",
      pending: "clear",
    });
    for (const hold of [fresh, { ...fresh, reused: true }]) {
      expect(tell(state, slot({ key: "k", starts: 2 }), "decision", hold)).toBe(
        copy.codes.RETURN_DECISION_CONFLICT,
      );
    }
    expect(copy.codes.RETURN_DECISION_CONFLICT).not.toMatch(/different|مختلف/);
  });

  it("leaves a check-Payments answer alone", () => {
    const state = answer({ message: copy.refundCheckPayments, kind: "check_payments" });
    expect(tell(state, slot({ key: "k", starts: 2 }))).toBe(copy.refundCheckPayments);
  });
});

describe("the reason-only sentences", () => {
  const claiming = sentences(en.returnGuard)
    .filter(([, sentence]) => /nothing was changed/i.test(sentence))
    .map(([key]) => key)
    .sort();

  it("exist for exactly the sentences that claim nothing changed", () => {
    expect(claiming.length).toBeGreaterThan(10);
    expect(Object.keys(en.returnGuard.reasons).sort()).toEqual(claiming);
    expect(Object.keys(ar.returnGuard.reasons).sort()).toEqual(claiming);
  });

  it("claim nothing, and are Arabic in Arabic", () => {
    for (const sentence of Object.values(en.returnGuard.reasons)) {
      expect(sentence).not.toMatch(NOTHING_CHANGED);
    }
    for (const sentence of [
      ...Object.values(ar.returnGuard.reasons),
      ar.returnGuard.attemptUnconfirmed,
    ]) {
      expect(sentence).not.toMatch(NOTHING_CHANGED);
      expect(sentence).not.toMatch(/[A-Za-z]/);
    }
  });
});
