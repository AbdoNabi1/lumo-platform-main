import { beforeEach, describe, expect, it } from "vitest";
import type { Database, TransactionClient } from "@platform/db";
import { PrismaStaffDirectoryRepository, PrismaTenantRepository } from "./prisma-repositories";

beforeEach(() => {
  expect.hasAssertions();
});

const PLATFORM = "platform";
const ID_1 = "00000000-0000-4000-8000-000000000001";
const ID_2 = "00000000-0000-4000-8000-000000000002";
const CREATED = new Date("2026-01-02T03:04:05.006Z");

const deps = {
  prisma: undefined as unknown as Database,
  tenantId: PLATFORM,
  outbox: undefined as never,
  context: undefined as never,
};

function tenantRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    tenantId: PLATFORM,
    slug: "alpha-store",
    name: "Alpha Store",
    status: "active",
    isolationTier: "pooled",
    branding: {},
    subscriptionRef: null,
    version: 1,
    createdAt: CREATED,
    updatedAt: CREATED,
    ...over,
  };
}

/** Records every argument object; `findMany`/`count`/`groupBy`/`findFirst` answer from the queues. */
function recordingTx(
  answers: {
    readonly findMany?: unknown[];
    readonly count?: number;
    readonly findFirst?: unknown;
    readonly groupBy?: unknown[];
  } = {},
) {
  const calls: { readonly method: string; readonly args: unknown }[] = [];
  const record = (method: string, result: unknown) => (args: unknown) => {
    calls.push({ method, args });
    return Promise.resolve(result);
  };
  const tx = {
    tenant: {
      findMany: record("tenant.findMany", answers.findMany ?? []),
      count: record("tenant.count", answers.count ?? 0),
      findFirst: record("tenant.findFirst", answers.findFirst ?? null),
      groupBy: record("tenant.groupBy", answers.groupBy ?? []),
    },
  };
  return { tx: tx as unknown as TransactionClient, calls };
}

function tenantRepository() {
  return new PrismaTenantRepository(deps);
}

describe("PrismaTenantRepository.search (recording client)", () => {
  it("without filters scopes findMany and count to the platform tenant only", async () => {
    const { tx, calls } = recordingTx({ findMany: [tenantRow(ID_1)], count: 1 });
    const result = await tenantRepository().search({ limit: 25 }, tx);
    expect(calls).toEqual([
      {
        method: "tenant.findMany",
        args: {
          where: { tenantId: PLATFORM },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 26,
        },
      },
      { method: "tenant.count", args: { where: { tenantId: PLATFORM } } },
    ]);
    expect(result.total).toBe(1);
    expect(result.hasNextPage).toBe(false);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.createdAt).toEqual(CREATED);
    expect(result.items[0]?.tenant.id.toString()).toBe(ID_1);
  });

  it("matches name OR slug case-insensitively and the count has the same where", async () => {
    const { tx, calls } = recordingTx();
    await tenantRepository().search({ text: "Alpha", limit: 10 }, tx);
    const expectedWhere = {
      tenantId: PLATFORM,
      OR: [
        { name: { contains: "Alpha", mode: "insensitive" } },
        { slug: { contains: "Alpha", mode: "insensitive" } },
      ],
    };
    expect(calls[0]?.args).toEqual({
      where: expectedWhere,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 11,
    });
    expect(calls[1]).toEqual({ method: "tenant.count", args: { where: expectedWhere } });
  });

  it.each([
    ["50%", "50\\%"],
    ["a_b", "a\\_b"],
    ["back\\slash", "back\\\\slash"],
    ["100%_\\", "100\\%\\_\\\\"],
    ["plain", "plain"],
  ])("escapes LIKE wildcards in the Prisma argument only: %s", async (text, escaped) => {
    const { tx, calls } = recordingTx();
    await tenantRepository().search({ text, limit: 5 }, tx);
    for (const call of calls) {
      const where = (call.args as { where: { OR: unknown } }).where;
      expect(where.OR).toEqual([
        { name: { contains: escaped, mode: "insensitive" } },
        { slug: { contains: escaped, mode: "insensitive" } },
      ]);
    }
  });

  it("applies status, ids and the keyset cursor to findMany but never the cursor to count", async () => {
    const { tx, calls } = recordingTx();
    await tenantRepository().search(
      {
        status: "suspended",
        ids: [ID_1, ID_2],
        after: { createdAt: CREATED, id: ID_2 },
        limit: 2,
      },
      tx,
    );
    expect(calls[0]?.args).toEqual({
      where: {
        tenantId: PLATFORM,
        status: "suspended",
        id: { in: [ID_1, ID_2] },
        AND: [
          {
            OR: [
              { createdAt: { lt: CREATED } },
              { AND: [{ createdAt: CREATED }, { id: { lt: ID_2 } }] },
            ],
          },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 3,
    });
    expect(calls[1]?.args).toEqual({
      where: { tenantId: PLATFORM, status: "suspended", id: { in: [ID_1, ID_2] } },
    });
    expect(Object.keys((calls[1]?.args as { where: object }).where)).not.toContain("AND");
  });

  it("uses no skip and no Prisma cursor argument", async () => {
    const { tx, calls } = recordingTx();
    await tenantRepository().search({ after: { createdAt: CREATED, id: ID_1 }, limit: 3 }, tx);
    const keys = Object.keys(calls[0]?.args as object).sort();
    expect(keys).toEqual(["orderBy", "take", "where"]);
  });

  it("trims the extra row and reports hasNextPage", async () => {
    const rows = [tenantRow(ID_1), tenantRow(ID_2, { slug: "beta", name: "Beta" })];
    const { tx } = recordingTx({ findMany: rows, count: 9 });
    const result = await tenantRepository().search({ limit: 1 }, tx);
    expect(result.hasNextPage).toBe(true);
    expect(result.items.map((record) => record.tenant.id.toString())).toEqual([ID_1]);
    expect(result.total).toBe(9);
  });

  it("an empty ids list matches nothing and reads nothing", async () => {
    const { tx, calls } = recordingTx();
    const result = await tenantRepository().search({ ids: [], limit: 5 }, tx);
    expect(result).toEqual({ items: [], hasNextPage: false, total: 0 });
    expect(calls).toEqual([]);
  });
});

describe("PrismaTenantRepository.findRecord / countByStatus (recording client)", () => {
  it("findRecord names id and the platform tenant and returns createdAt", async () => {
    const { tx, calls } = recordingTx({ findFirst: tenantRow(ID_1) });
    const record = await tenantRepository().findRecord(ID_1, tx);
    expect(calls).toEqual([
      { method: "tenant.findFirst", args: { where: { id: ID_1, tenantId: PLATFORM } } },
    ]);
    expect(record?.createdAt).toEqual(CREATED);
    expect(record?.tenant.name).toBe("Alpha Store");
  });

  it("findRecord returns null when there is no row", async () => {
    const { tx } = recordingTx({ findFirst: null });
    expect(await tenantRepository().findRecord(ID_1, tx)).toBeNull();
  });

  it("countByStatus groups under the platform tenant and zero-fills missing statuses", async () => {
    const { tx, calls } = recordingTx({
      groupBy: [
        { status: "active", _count: { _all: 4 } },
        { status: "cancelled", _count: { _all: 1 } },
        { status: "legacy-unknown", _count: { _all: 7 } },
      ],
    });
    const counts = await tenantRepository().countByStatus(tx);
    expect(calls).toEqual([
      {
        method: "tenant.groupBy",
        args: { by: ["status"], where: { tenantId: PLATFORM }, _count: { _all: true } },
      },
    ]);
    expect(counts).toEqual({ active: 4, suspended: 0, cancelled: 1 });
  });
});

/** Throws if `findMany` is touched: owner lookup is one `findFirst` per shop. */
function staffTx(emailsByShop: Readonly<Record<string, string | null>>) {
  const calls: unknown[] = [];
  const tx = {
    staffDirectoryEntry: {
      findFirst: (args: { where: { shopRef: string } }) => {
        calls.push(args);
        const email = emailsByShop[args.where.shopRef] ?? null;
        return Promise.resolve(email === null ? null : { email });
      },
      findMany: () => {
        throw new Error("staffDirectoryEntry.findMany must not be called");
      },
    },
  };
  return { tx: tx as unknown as TransactionClient, calls };
}

describe("PrismaStaffDirectoryRepository.ownerEmailsOf (recording client)", () => {
  it("runs exactly one owner-only findFirst per distinct shop, in first-seen order", async () => {
    const { tx, calls } = staffTx({ S1: "one@x.test", S2: "two@x.test" });
    const owners = await new PrismaStaffDirectoryRepository(deps).ownerEmailsOf(
      ["S1", "S2", "S1"],
      tx,
    );
    const shape = (shopRef: string) => ({
      where: { tenantId: PLATFORM, shopRef },
      orderBy: [{ createdAt: "asc" }, { email: "asc" }],
      select: { email: true },
    });
    expect(calls).toEqual([shape("S1"), shape("S2")]);
    expect(Object.fromEntries(owners)).toEqual({ S1: "one@x.test", S2: "two@x.test" });
  });

  it("selects the email column only", async () => {
    const { tx, calls } = staffTx({ S1: "one@x.test" });
    await new PrismaStaffDirectoryRepository(deps).ownerEmailsOf(["S1"], tx);
    expect((calls[0] as { select: unknown }).select).toEqual({ email: true });
  });

  it("makes zero client calls for an empty input", async () => {
    const { tx, calls } = staffTx({});
    const owners = await new PrismaStaffDirectoryRepository(deps).ownerEmailsOf([], tx);
    expect(owners.size).toBe(0);
    expect(calls).toEqual([]);
  });

  it("leaves a shop without a row out of the map", async () => {
    const { tx } = staffTx({ S1: "one@x.test", S2: null });
    const owners = await new PrismaStaffDirectoryRepository(deps).ownerEmailsOf(["S1", "S2"], tx);
    expect([...owners.keys()]).toEqual(["S1"]);
    expect(owners.has("S2")).toBe(false);
  });
});
