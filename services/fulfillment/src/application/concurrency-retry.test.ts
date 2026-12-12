import { beforeEach, describe, expect, it } from "vitest";
import { ConcurrencyError } from "@platform/utils";
import { isRetryableAttemptError, withConcurrencyRetry } from "./concurrency-retry";

beforeEach(() => {
  expect.hasAssertions();
});

describe("withConcurrencyRetry", () => {
  it("retries a ConcurrencyError and returns the later success", async () => {
    let calls = 0;
    const result = await withConcurrencyRetry(5, () => {
      calls += 1;
      return calls < 3 ? Promise.reject(new ConcurrencyError("stale")) : Promise.resolve("ok");
    });
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("rethrows the ConcurrencyError once attempts are exhausted", async () => {
    let calls = 0;
    await expect(
      withConcurrencyRetry(2, () => {
        calls += 1;
        return Promise.reject(new ConcurrencyError("stale"));
      }),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect(calls).toBe(2);
  });

  it("does not retry any other error", async () => {
    let calls = 0;
    await expect(
      withConcurrencyRetry(5, () => {
        calls += 1;
        return Promise.reject(new Error("boom"));
      }),
    ).rejects.toThrow("boom");
    expect(calls).toBe(1);
  });
});

describe("isRetryableAttemptError — the whole-attempt classifier", () => {
  it.each([
    ["a ConcurrencyError", new ConcurrencyError("stale")],
    ["Prisma P2034 (write conflict)", Object.assign(new Error("conflict"), { code: "P2034" })],
    ["a bare SQLSTATE 55P03 (lock timeout)", Object.assign(new Error("x"), { code: "55P03" })],
    ["a bare SQLSTATE 40P01 (deadlock)", Object.assign(new Error("x"), { code: "40P01" })],
    ["a serialization failure 40001", Object.assign(new Error("x"), { code: "40001" })],
    [
      "a raw-query error with the SQLSTATE in meta.code",
      Object.assign(new Error("x"), { code: "P2010", meta: { code: "55P03" } }),
    ],
    ["a message naming the lock timeout", new Error("canceling statement due to lock timeout")],
    ["a deadlock message", new Error("ERROR: deadlock detected")],
    ["a wrapped cause", new Error("outer", { cause: new Error("55P03 lock_not_available") })],
  ])("retries %s", (_name, error) => {
    expect(isRetryableAttemptError(error)).toBe(true);
  });

  it.each([
    ["a unique violation (P2002)", Object.assign(new Error("unique"), { code: "P2002" })],
    [
      "a statement timeout (57014)",
      Object.assign(new Error("statement timeout"), { code: "57014" }),
    ],
    ["a CHECK violation (23514)", Object.assign(new Error("check"), { code: "23514" })],
    ["a plain error", new Error("boom")],
    ["a string", "55P03"],
    ["undefined", undefined],
  ])("does not retry %s", (_name, error) => {
    expect(isRetryableAttemptError(error)).toBe(false);
  });

  it("stops following a cyclic cause chain", () => {
    const loop: Record<string, unknown> = { message: "loop" };
    loop["cause"] = loop;

    expect(isRetryableAttemptError(loop)).toBe(false);
  });

  it("withConcurrencyRetry retries a lock timeout and rethrows a non-retryable error at once", async () => {
    let calls = 0;
    const result = await withConcurrencyRetry(3, () => {
      calls += 1;
      return calls < 2
        ? Promise.reject(Object.assign(new Error("x"), { code: "55P03" }))
        : Promise.resolve("ok");
    });
    expect(result).toBe("ok");

    let other = 0;
    await expect(
      withConcurrencyRetry(5, () => {
        other += 1;
        return Promise.reject(Object.assign(new Error("unique"), { code: "P2002" }));
      }),
    ).rejects.toThrow("unique");
    expect(other).toBe(1);
  });
});
