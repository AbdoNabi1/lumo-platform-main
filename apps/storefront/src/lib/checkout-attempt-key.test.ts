import { beforeEach, describe, expect, it } from "vitest";
import { attemptKey, clearAttemptKey, isAttemptKey, peekAttemptKey } from "./checkout-attempt-key";

beforeEach(() => {
  window.sessionStorage.clear();
  clearAttemptKey("complete", "cs-1");
  clearAttemptKey("payment", "cs-1");
  clearAttemptKey("complete", "cs-2");
});

describe("checkout attempt keys", () => {
  it("are UUIDs, and the server-side check accepts exactly that shape", () => {
    expect(isAttemptKey(attemptKey("complete", "cs-1"))).toBe(true);
    for (const bad of [
      "",
      "abc",
      42,
      null,
      undefined,
      "0b0e6c5e-5d5b-4a58-8f3f-5a1c2f9d7e1",
      "x".repeat(36),
    ]) {
      expect(isAttemptKey(bad)).toBe(false);
    }
  });

  it("stay the same for every retry of one attempt, also across a reload (sessionStorage)", () => {
    const first = attemptKey("complete", "cs-1");
    expect(attemptKey("complete", "cs-1")).toBe(first);
    expect(peekAttemptKey("complete", "cs-1")).toBe(first);
    expect(window.sessionStorage.getItem("morbeh.checkout.complete-attempt.cs-1")).toBe(first);
  });

  it("are separate per checkout session and per kind (completion vs payment)", () => {
    const complete = attemptKey("complete", "cs-1");
    expect(attemptKey("payment", "cs-1")).not.toBe(complete);
    expect(attemptKey("complete", "cs-2")).not.toBe(complete);
  });

  it("are replaced only after being cleared (a definitive refusal)", () => {
    const first = attemptKey("complete", "cs-1");
    clearAttemptKey("complete", "cs-1");
    expect(peekAttemptKey("complete", "cs-1")).toBeNull();
    expect(attemptKey("complete", "cs-1")).not.toBe(first);
  });

  it("ignore a stored value that is not a key", () => {
    window.sessionStorage.setItem("morbeh.checkout.complete-attempt.cs-1", "garbage");
    expect(peekAttemptKey("complete", "cs-1")).toBeNull();
    expect(isAttemptKey(attemptKey("complete", "cs-1"))).toBe(true);
  });
});
