import { ConcurrencyError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { isRetryableTransactionError, withTransactionRetry } from "./transaction-retry";

beforeEach(() => {
  expect.hasAssertions();
});

/** Shapes Prisma 6 gives these failures (duck-typed: the application layer never imports Prisma). */
const prismaKnown = (code: string, meta?: Record<string, unknown>, message = "failed") =>
  Object.assign(new Error(message), { code, ...(meta !== undefined ? { meta } : {}) });

describe("isRetryableTransactionError", () => {
  it("retries a CAS ConcurrencyError", () => {
    expect(isRetryableTransactionError(new ConcurrencyError("modified concurrently"))).toBe(true);
  });

  it("retries Prisma P2034 (write conflict / deadlock)", () => {
    expect(isRetryableTransactionError(prismaKnown("P2034"))).toBe(true);
  });

  it.each(["55P03", "40P01", "40001"])(
    "retries a raw-query P2010 carrying SQLSTATE %s in meta.code",
    (sqlstate) => {
      expect(isRetryableTransactionError(prismaKnown("P2010", { code: sqlstate }))).toBe(true);
    },
  );

  it("retries a bare SQLSTATE code", () => {
    expect(isRetryableTransactionError(prismaKnown("55P03"))).toBe(true);
  });

  it.each([
    "canceling statement due to lock timeout",
    "deadlock detected",
    "could not serialize access due to concurrent update",
    "Raw query failed. Code: `55P03`. Message: `ERROR: lock not available`",
  ])("retries by message when only the text survives: %s", (message) => {
    expect(isRetryableTransactionError(new Error(message))).toBe(true);
  });

  it("looks through the cause chain", () => {
    const wrapped = new Error("wrapper", { cause: prismaKnown("P2010", { code: "55P03" }) });
    expect(isRetryableTransactionError(wrapped)).toBe(true);
  });

  it.each([
    ["a unique violation", prismaKnown("P2002", undefined, "Unique constraint failed")],
    ["a CHECK violation", prismaKnown("P2010", { code: "23514" }, "violates check constraint")],
    ["a statement timeout", prismaKnown("P2010", { code: "57014" }, "statement timeout")],
    ["an expired transaction", prismaKnown("P2028", undefined, "Transaction API error")],
    ["a plain error", new Error("boom")],
    ["a string", "55P03"],
    ["null", null],
  ])("does not retry %s", (_name, error) => {
    expect(isRetryableTransactionError(error)).toBe(false);
  });
});

describe("withTransactionRetry", () => {
  it("repeats the whole attempt after a retryable failure, then returns", async () => {
    let attempts = 0;
    const result = await withTransactionRetry(5, () => {
      attempts += 1;
      return attempts < 3
        ? Promise.reject(new ConcurrencyError("conflict"))
        : Promise.resolve("done");
    });
    expect(result).toBe("done");
    expect(attempts).toBe(3);
  });

  it("rethrows the last retryable error once the attempts are exhausted", async () => {
    let attempts = 0;
    await expect(
      withTransactionRetry(3, () => {
        attempts += 1;
        return Promise.reject(prismaKnown("P2034"));
      }),
    ).rejects.toMatchObject({ code: "P2034" });
    expect(attempts).toBe(3);
  });

  it("never repeats a non-retryable failure", async () => {
    let attempts = 0;
    await expect(
      withTransactionRetry(5, () => {
        attempts += 1;
        return Promise.reject(new Error("unique constraint"));
      }),
    ).rejects.toThrow("unique constraint");
    expect(attempts).toBe(1);
  });
});
