import { describe, expect, it } from "vitest";
import { ConcurrencyError } from "@platform/utils";
import { isRetryableTransactionError, withTransactionRetry } from "./transaction-retry";

const prismaKnown = (code: string, meta?: Record<string, unknown>, message = "failed") =>
  Object.assign(new Error(message), { code, ...(meta !== undefined ? { meta } : {}) });

describe("returns transaction retry", () => {
  it("retries exactly the SQLSTATE set Inventory retries (55P03, 40P01, 40001), by code, meta.code, message and cause", () => {
    expect.hasAssertions();
    for (const sqlstate of ["55P03", "40P01", "40001"]) {
      expect(isRetryableTransactionError(prismaKnown(sqlstate)), sqlstate).toBe(true);
      expect(isRetryableTransactionError(prismaKnown("P2010", { code: sqlstate })), sqlstate).toBe(
        true,
      );
      expect(isRetryableTransactionError(new Error(`ERROR ${sqlstate}`)), sqlstate).toBe(true);
      expect(
        isRetryableTransactionError(new Error("w", { cause: prismaKnown(sqlstate) })),
        sqlstate,
      ).toBe(true);
    }
    expect(isRetryableTransactionError(new Error("canceling statement due to lock timeout"))).toBe(
      true,
    );
  });

  it("retries a ConcurrencyError and Prisma P2034 and re-runs the whole attempt", async () => {
    expect.hasAssertions();
    expect(isRetryableTransactionError(new ConcurrencyError("v"))).toBe(true);
    expect(isRetryableTransactionError(prismaKnown("P2034"))).toBe(true);
    let runs = 0;
    const value = await withTransactionRetry(5, () => {
      runs += 1;
      if (runs === 1) return Promise.reject(new ConcurrencyError("v"));
      if (runs === 2) return Promise.reject(prismaKnown("P2034"));
      return Promise.resolve("done");
    });
    expect(value).toBe("done");
    expect(runs).toBe(3);
  });

  it("does not retry other errors (unique/CHECK violation, statement timeout, plain error) and gives up after the last attempt", async () => {
    expect.hasAssertions();
    for (const error of [
      prismaKnown("P2002", undefined, "Unique constraint failed"),
      prismaKnown("P2010", { code: "23514" }, "violates check constraint"),
      prismaKnown("P2010", { code: "57014" }, "statement timeout"),
      new Error("boom"),
      "55P03",
      null,
    ]) {
      expect(isRetryableTransactionError(error)).toBe(false);
    }
    let runs = 0;
    await expect(
      withTransactionRetry(3, () => {
        runs += 1;
        return Promise.reject(new ConcurrencyError("always"));
      }),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect(runs).toBe(3);
    let plain = 0;
    await expect(
      withTransactionRetry(5, () => {
        plain += 1;
        return Promise.reject(new Error("boom"));
      }),
    ).rejects.toThrow("boom");
    expect(plain).toBe(1);
  });
});
