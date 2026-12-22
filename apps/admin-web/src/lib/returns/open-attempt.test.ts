import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { ReturnActionState } from "./action-state";
import { leftAttemptOpen, unconfirmedMessage } from "./open-attempt";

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
    expect(leftAttemptOpen({ status: "kept" }, error)).toBe(true);
    // a storage that could not be used has removed nothing either
    expect(leftAttemptOpen({ status: "unavailable" }, error)).toBe(true);
  });

  it("is false once the record is gone, and never for a success", () => {
    expect(leftAttemptOpen({ status: "cleared" }, error)).toBe(false);
    expect(leftAttemptOpen({ status: "kept" }, { status: "success" })).toBe(false);
    expect(leftAttemptOpen({ status: "kept" }, { status: "idle" })).toBe(false);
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
