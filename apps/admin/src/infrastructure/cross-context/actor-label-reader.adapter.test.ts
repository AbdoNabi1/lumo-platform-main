import type { Database } from "@platform/db";
import { beforeEach, describe, expect, it } from "vitest";
import { NoActorLabels, PrismaActorLabelReader } from "./actor-label-reader.adapter";

beforeEach(() => {
  expect.hasAssertions();
});

type Call =
  | { kind: "delegate"; method: string; args: unknown }
  | { kind: "raw"; values: unknown[] }
  | { kind: "transaction"; event: "begin" | "commit" };

/** Records what the adapter sends; returns the scripted principal rows. It never emulates SQL. */
function recorder(rows: { externalId: string; displayName: string }[]) {
  const calls: Call[] = [];
  const client = {
    securityPrincipal: {
      findMany: (args: unknown) => {
        calls.push({ kind: "delegate", method: "findMany", args });
        return Promise.resolve(rows);
      },
    },
    $executeRaw: (_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ kind: "raw", values });
      return Promise.resolve(0);
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push({ kind: "transaction", event: "begin" });
      const result = await fn(client);
      calls.push({ kind: "transaction", event: "commit" });
      return result;
    },
  };
  return { calls, prisma: client as unknown as Database };
}

describe("PrismaActorLabelReader", () => {
  it("ONE findMany with where {tenantId, externalId in ids} and select externalId, displayName", async () => {
    const { prisma, calls } = recorder([]);
    await new PrismaActorLabelReader({ prisma }).labels("tenant-a", [
      "staff-1",
      "staff-3",
      "staff-1",
    ]);
    const finds = calls.filter((call) => call.kind === "delegate");
    expect(finds).toHaveLength(1);
    expect(finds[0]).toEqual({
      kind: "delegate",
      method: "findMany",
      args: {
        where: { tenantId: "tenant-a", externalId: { in: ["staff-1", "staff-3"] } },
        select: { externalId: true, displayName: true },
      },
    });
  });

  it("blank display names are omitted and names are trimmed", async () => {
    const { prisma } = recorder([
      { externalId: "staff-1", displayName: "  Amira " },
      { externalId: "staff-3", displayName: "   " },
      { externalId: "staff-4", displayName: "" },
    ]);
    const labels = await new PrismaActorLabelReader({ prisma }).labels("tenant-a", [
      "staff-1",
      "staff-3",
      "staff-4",
    ]);
    expect([...labels]).toEqual([["staff-1", "Amira"]]);
  });

  it("a display name that is an email address is omitted", async () => {
    const { prisma } = recorder([
      { externalId: "staff-1", displayName: "Amira" },
      { externalId: "staff-2", displayName: "owner@example.test" },
    ]);
    const labels = await new PrismaActorLabelReader({ prisma }).labels("tenant-a", [
      "staff-1",
      "staff-2",
    ]);
    expect([...labels]).toEqual([["staff-1", "Amira"]]);
  });

  it("a display name that is only the account's own id is omitted", async () => {
    const { prisma } = recorder([
      { externalId: "staff-1", displayName: "Amira" },
      { externalId: "staff-2", displayName: " staff-2 " },
      { externalId: "staff-3", displayName: "staff-1" },
    ]);
    const labels = await new PrismaActorLabelReader({ prisma }).labels("tenant-a", [
      "staff-1",
      "staff-2",
      "staff-3",
    ]);
    // another account's id is a strange name, but it is the name this account was given
    expect([...labels]).toEqual([
      ["staff-1", "Amira"],
      ["staff-3", "staff-1"],
    ]);
  });

  it("an unknown id is absent, not an error", async () => {
    const { prisma } = recorder([{ externalId: "staff-1", displayName: "Amira" }]);
    const labels = await new PrismaActorLabelReader({ prisma }).labels("tenant-a", [
      "staff-1",
      "staff-9",
    ]);
    expect(labels.get("staff-1")).toBe("Amira");
    expect(labels.has("staff-9")).toBe(false);
  });

  it("runs through runReadScoped (set_config first) and makes no call for no ids", async () => {
    const { prisma, calls } = recorder([]);
    const reader = new PrismaActorLabelReader({ prisma });
    await reader.labels("tenant-a", ["staff-1"]);
    expect(calls.map((call) => call.kind)).toEqual([
      "transaction",
      "raw",
      "delegate",
      "transaction",
    ]);
    const raw = calls[1];
    expect(raw?.kind === "raw" && raw.values).toEqual(["tenant-a"]);

    const idle = recorder([]);
    expect(
      await new PrismaActorLabelReader({ prisma: idle.prisma }).labels("tenant-a", []),
    ).toEqual(new Map());
    expect(
      await new PrismaActorLabelReader({ prisma: idle.prisma }).labels("tenant-a", [""]),
    ).toEqual(new Map());
    expect(idle.calls).toEqual([]);
  });

  it("NoActorLabels returns an empty map", async () => {
    expect(await new NoActorLabels().labels()).toEqual(new Map());
  });
});
