import { describe, expect, it, vi } from "vitest";
import { PrismaUnitOfWork } from "./prisma-repository";

function fakePrisma() {
  const tx = { marker: "tx" };
  const prisma = {
    $transaction: vi.fn((fn: (tx: unknown) => Promise<unknown>, _options?: unknown) => fn(tx)),
  };
  return { prisma, tx };
}

describe("PrismaUnitOfWork options", () => {
  it("without options behaves as before: Prisma's own defaults, no tenant statement", async () => {
    expect.hasAssertions();
    const { prisma, tx } = fakePrisma();
    const seen = await new PrismaUnitOfWork(prisma as never).run((context) =>
      Promise.resolve(context),
    );
    expect(seen).toBe(tx);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: undefined,
      timeout: undefined,
    });
  });

  it("forwards { timeoutMs, maxWaitMs } to every transaction it opens", async () => {
    expect.hasAssertions();
    const { prisma } = fakePrisma();
    const uow = new PrismaUnitOfWork(prisma as never, { timeoutMs: 30_000, maxWaitMs: 10_000 });
    await uow.run(() => Promise.resolve("a"));
    await uow.run(() => Promise.resolve("b"));
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    for (const call of prisma.$transaction.mock.calls) {
      expect(call[1]).toEqual({ maxWait: 10_000, timeout: 30_000 });
    }
  });

  it("a rejecting work rejects run", async () => {
    expect.hasAssertions();
    const { prisma } = fakePrisma();
    await expect(
      new PrismaUnitOfWork(prisma as never, { timeoutMs: 1 }).run(() =>
        Promise.reject(new Error("x")),
      ),
    ).rejects.toThrow("x");
  });
});
