import { PrismaTenantRepository } from "@platform/tenancy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeCore } from "../composition";
import { readTenantDirectoryPage, TENANT_DIRECTORY_PAGE_SIZE } from "./tenant-directory-reader";

const PLATFORM = "platform-tenant";

interface FindManyArgs {
  readonly where: Record<string, unknown>;
  readonly orderBy: unknown;
  readonly take: number;
  readonly select?: unknown;
}

/**
 * A fake Prisma whose transaction records every statement (the `set_config` scope) and every `tenant.findMany`, in
 * order, over directory rows held in memory (sorted by id like the real `orderBy`).
 */
function fakeDirectory(rows: readonly { id: string; status?: string }[]) {
  const trace: string[] = [];
  const scopes: unknown[][] = [];
  const findManyArgs: FindManyArgs[] = [];
  const tx = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      trace.push("scope");
      scopes.push([strings.join("?"), ...values]);
      return 1;
    }),
    tenant: {
      findMany: vi.fn(async (args: FindManyArgs) => {
        trace.push("findMany");
        findManyArgs.push(args);
        const gt = (args.where["id"] as { gt?: string } | undefined)?.gt;
        return rows
          .filter((row) => gt === undefined || row.id > gt)
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .slice(0, args.take)
          .map((row) => ({
            id: row.id,
            tenantId: PLATFORM,
            slug: `shop-${row.id}`,
            name: `Shop ${row.id}`,
            status: row.status ?? "active",
            isolationTier: "pooled",
            branding: {},
            subscriptionRef: null,
            version: 0,
          }));
      }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const core = { prisma, platformTenantId: PLATFORM } as unknown as RuntimeCore;
  return { core, tx, trace, scopes, findManyArgs, prisma };
}

const ids = (n: number): { id: string }[] =>
  Array.from({ length: n }, (_, i) => ({ id: `t-${String(i + 1).padStart(3, "0")}` }));

beforeEach(() => {
  expect.hasAssertions();
});

describe("readTenantDirectoryPage", () => {
  it("reads under the PLATFORM scope: set_config(app.tenant_id) first, as a bound parameter, then the read", async () => {
    const { core, trace, scopes } = fakeDirectory(ids(3));

    await readTenantDirectoryPage(core);

    expect(trace).toEqual(["scope", "findMany"]);
    expect(scopes).toEqual([[expect.stringContaining("set_config('app.tenant_id'"), PLATFORM]]);
    expect(String(scopes[0]?.[0])).not.toContain(PLATFORM);
  });

  it("uses the platform tenant's predicate, ascending id order and a one-row over-fetch of the 50 page", async () => {
    const { core, findManyArgs } = fakeDirectory(ids(3));

    await readTenantDirectoryPage(core);

    expect(TENANT_DIRECTORY_PAGE_SIZE).toBe(50);
    expect(findManyArgs).toEqual([
      {
        where: { tenantId: PLATFORM },
        orderBy: { id: "asc" },
        take: 51,
        select: { id: true },
      },
    ]);
  });

  it("applies the cursor as id > after", async () => {
    const { core, findManyArgs } = fakeDirectory(ids(3));

    await readTenantDirectoryPage(core, "t-002");

    expect(findManyArgs[0]?.where).toEqual({ tenantId: PLATFORM, id: { gt: "t-002" } });
  });

  it("returns every id and no continuation for a short page", async () => {
    const { core } = fakeDirectory(ids(3));

    await expect(readTenantDirectoryPage(core)).resolves.toEqual({
      ids: ["t-001", "t-002", "t-003"],
      next: null,
    });
  });

  it("an exactly-full page has no continuation (nothing was over-fetched)", async () => {
    const { core } = fakeDirectory(ids(50));

    const page = await readTenantDirectoryPage(core);

    expect(page.ids).toHaveLength(50);
    expect(page.next).toBeNull();
  });

  it("pages 120 rows as 50 / 50 / 20, each continuation being the last id of the page", async () => {
    const { core } = fakeDirectory(ids(120));

    const first = await readTenantDirectoryPage(core);
    expect(first.ids).toHaveLength(50);
    expect(first.next).toBe("t-050");
    const second = await readTenantDirectoryPage(core, first.next ?? undefined);
    expect(second.ids[0]).toBe("t-051");
    expect(second.ids).toHaveLength(50);
    expect(second.next).toBe("t-100");
    const third = await readTenantDirectoryPage(core, second.next ?? undefined);
    expect(third.ids).toHaveLength(20);
    expect(third.ids.at(-1)).toBe("t-120");
    expect(third.next).toBeNull();
  });

  it("does not filter status: suspended and cancelled rows are included", async () => {
    const { core, findManyArgs } = fakeDirectory([
      { id: "a", status: "active" },
      { id: "b", status: "suspended" },
      { id: "c", status: "cancelled" },
    ]);

    const page = await readTenantDirectoryPage(core);

    expect(page.ids).toEqual(["a", "b", "c"]);
    expect(JSON.stringify(findManyArgs[0]?.where)).not.toContain("status");
  });

  it("an empty directory is an empty page without a continuation", async () => {
    const { core } = fakeDirectory([]);

    await expect(readTenantDirectoryPage(core)).resolves.toEqual({ ids: [], next: null });
  });

  it("honours an explicit page size", async () => {
    const { core, findManyArgs } = fakeDirectory(ids(10));

    const page = await readTenantDirectoryPage(core, undefined, 4);

    expect(findManyArgs[0]?.take).toBe(5);
    expect(page).toEqual({ ids: ["t-001", "t-002", "t-003", "t-004"], next: "t-004" });
  });

  it("propagates a database failure (the tick, not this reader, decides what to do)", async () => {
    const { core, tx } = fakeDirectory(ids(1));
    tx.tenant.findMany.mockRejectedValueOnce(new Error("connection reset"));

    await expect(readTenantDirectoryPage(core)).rejects.toThrow("connection reset");
  });
});

describe("equivalence with PrismaTenantRepository.list (the directory the tenancy service pages)", () => {
  /** Same fixture rows through both readers: the findMany predicate/order/limit must be identical. */
  it("issues the same where / orderBy / take for the first page and for a continuation", async () => {
    const fixture = ids(120);
    const viaReader = fakeDirectory(fixture);
    const viaRepository = fakeDirectory(fixture);
    const repository = new PrismaTenantRepository({
      prisma: viaRepository.prisma as never,
      outbox: undefined as never,
      context: undefined as never,
      tenantId: PLATFORM,
    });

    const listed = await repository.list({ first: 50 }, viaRepository.tx);
    const read = await readTenantDirectoryPage(viaReader.core);
    expect(read.ids).toEqual(listed.items.map((tenant) => tenant.id.toString()));

    const listedNext = await repository.list(
      { first: 50, after: listed.pageInfo.endCursor ?? undefined },
      viaRepository.tx,
    );
    const readNext = await readTenantDirectoryPage(viaReader.core, read.next ?? undefined);
    expect(readNext.ids).toEqual(listedNext.items.map((tenant) => tenant.id.toString()));

    const comparable = (args: FindManyArgs) => ({
      where: args.where,
      orderBy: args.orderBy,
      take: args.take,
    });
    expect(viaReader.findManyArgs.map(comparable)).toEqual(
      viaRepository.findManyArgs.map(comparable),
    );
  });
});
