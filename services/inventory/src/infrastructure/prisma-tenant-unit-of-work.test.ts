import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRecordingPrisma } from "../testing/recording-prisma";
import { TENANT_A } from "../testing/stock-fixtures";
import { STOCK_TRANSACTION_OPTIONS } from "../composition";
import { PrismaTenantUnitOfWork } from "./prisma-tenant-unit-of-work";

beforeEach(() => {
  expect.hasAssertions();
});

describe("PrismaTenantUnitOfWork", () => {
  it("issues set_config('app.tenant_id', tenant, true) as the FIRST statement, before work", async () => {
    const recorder = createRecordingPrisma();
    const uow = new PrismaTenantUnitOfWork(recorder.prisma);
    await uow.run(TENANT_A, async (tx) => {
      recorder.calls.push({ kind: "raw", sql: "WORK-MARKER", values: [] });
      expect(tx).toBeDefined();
    });
    expect(recorder.calls[0]).toEqual({ kind: "transaction", event: "begin" });
    const first = recorder.calls[1];
    expect(first?.kind).toBe("raw");
    if (first?.kind === "raw") {
      expect(first.sql).toContain("set_config('app.tenant_id', ?, true)");
      expect(first.values).toEqual([TENANT_A]);
    }
    expect(recorder.calls[2]).toEqual({ kind: "raw", sql: "WORK-MARKER", values: [] });
    expect(recorder.calls[3]).toEqual({ kind: "transaction", event: "commit" });
  });

  it("hands the transaction client to work", async () => {
    const recorder = createRecordingPrisma({ "inventoryAdjustment.findMany": [] });
    const uow = new PrismaTenantUnitOfWork(recorder.prisma);
    const seen = await uow.run(TENANT_A, async (tx) => tx);
    expect(seen).toBe(recorder.prisma);
  });

  it("a rejecting work rejects run and is not swallowed", async () => {
    const recorder = createRecordingPrisma();
    const uow = new PrismaTenantUnitOfWork(recorder.prisma);
    await expect(
      uow.run(TENANT_A, async () => {
        throw new Error("history append failed");
      }),
    ).rejects.toThrow("history append failed");
    expect(recorder.calls.at(-1)).toEqual({ kind: "transaction", event: "rollback" });
    expect(
      recorder.calls.some((call) => call.kind === "transaction" && call.event === "commit"),
    ).toBe(false);
  });

  it("does not use the unscoped PrismaUnitOfWork/runInTransaction path", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./prisma-tenant-unit-of-work.ts", import.meta.url)),
      "utf-8",
    );
    expect(source).toContain("runInTenantTransaction");
    const code = source
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("*") && !line.trimStart().startsWith("/**"))
      .join("\n");
    expect(code).not.toContain("PrismaUnitOfWork");
    expect(code).not.toMatch(/\brunInTransaction\b/);
  });
});

describe("PrismaTenantUnitOfWork transaction options", () => {
  it("forwards the supplied options to the transaction and sets the tenant first", async () => {
    const recorder = createRecordingPrisma();
    const uow = new PrismaTenantUnitOfWork(recorder.prisma, {
      timeoutMs: 30_000,
      maxWaitMs: 10_000,
    });
    await uow.run(TENANT_A, async () => undefined);
    expect(recorder.transactionOptions).toEqual([{ maxWait: 10_000, timeout: 30_000 }]);
    expect(recorder.calls[1]?.kind).toBe("raw");
  });

  it("without options Prisma's defaults apply (nothing forwarded)", async () => {
    const recorder = createRecordingPrisma();
    await new PrismaTenantUnitOfWork(recorder.prisma).run(TENANT_A, async () => undefined);
    expect(recorder.transactionOptions).toEqual([{ maxWait: undefined, timeout: undefined }]);
  });

  it("the production composition uses 30 s / 10 s", () => {
    expect(STOCK_TRANSACTION_OPTIONS).toEqual({ timeoutMs: 30_000, maxWaitMs: 10_000 });
  });
});
