import { beforeEach, describe, expect, it } from "vitest";
import { createRecordingPrisma } from "../testing/recording-prisma";
import { fid, TENANT_A } from "../testing/catalog-fixtures";
import { PrismaProductRepository } from "./prisma-catalog-repositories";

beforeEach(() => {
  expect.hasAssertions();
});

function repoOver(recorder: ReturnType<typeof createRecordingPrisma>): PrismaProductRepository {
  // outbox/context are never touched by the read path
  return new PrismaProductRepository({
    prisma: recorder.prisma,
    outbox: undefined as never,
    context: undefined as never,
  });
}

interface FindManyArgs {
  where: Record<string, unknown>;
  include: unknown;
  orderBy: unknown;
  take: number;
}
function findManyArgs(recorder: ReturnType<typeof createRecordingPrisma>): FindManyArgs {
  const call = recorder.delegateCalls().find((entry) => entry.method === "findMany");
  expect(call?.delegate).toBe("product");
  return call?.args as FindManyArgs;
}

describe("PrismaProductRepository.listFiltered", () => {
  it("where carries tenantId, deletedAt null and the filter fields", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).listFiltered(
      {
        status: "draft",
        brandId: fid(0xb1),
        productType: "Mug",
        tag: "sale",
        sort: "created_desc",
      },
      { first: 10 },
      TENANT_A,
      recorder.prisma,
    );
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      deletedAt: null,
      publishState: "draft",
      brandId: fid(0xb1),
      productType: { equals: "Mug", mode: "insensitive" },
      tags: { has: "sale" },
    });

    const bare = createRecordingPrisma();
    await repoOver(bare).listFiltered({ sort: "created_asc" }, {}, TENANT_A, bare.prisma);
    expect(findManyArgs(bare).where).toEqual({ tenantId: TENANT_A, deletedAt: null });
  });

  it("tags: { has: tag }, productType equals insensitive, publishState = status; the free-text query is the name/sku/slug OR", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).listFiltered(
      { query: "mug", status: "archived", sort: "created_desc" },
      {},
      TENANT_A,
      recorder.prisma,
    );
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      deletedAt: null,
      publishState: "archived",
      OR: [
        { name: { contains: "mug", mode: "insensitive" } },
        { sku: { contains: "mug", mode: "insensitive" } },
        { slug: { contains: "mug", mode: "insensitive" } },
      ],
    });
  });

  it("created_desc → orderBy id desc and id lt; created_asc → id asc and id gt", async () => {
    const desc = createRecordingPrisma();
    await repoOver(desc).listFiltered(
      { sort: "created_desc" },
      { first: 10, after: fid(0x50) },
      TENANT_A,
      desc.prisma,
    );
    expect(findManyArgs(desc).orderBy).toEqual({ id: "desc" });
    expect(findManyArgs(desc).where["id"]).toEqual({ lt: fid(0x50) });

    const asc = createRecordingPrisma();
    await repoOver(asc).listFiltered(
      { sort: "created_asc" },
      { first: 10, after: fid(0x50) },
      TENANT_A,
      asc.prisma,
    );
    expect(findManyArgs(asc).orderBy).toEqual({ id: "asc" });
    expect(findManyArgs(asc).where["id"]).toEqual({ gt: fid(0x50) });

    const none = createRecordingPrisma();
    await repoOver(none).listFiltered({ sort: "created_desc" }, {}, TENANT_A, none.prisma);
    expect(Object.keys(findManyArgs(none).where)).not.toContain("id");
  });

  it("take first+1, include variants", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).listFiltered(
      { sort: "created_desc" },
      { first: 25 },
      TENANT_A,
      recorder.prisma,
    );
    const args = findManyArgs(recorder);
    expect(args.take).toBe(26);
    expect(args.include).toEqual({ variants: true });

    const clamped = createRecordingPrisma();
    await repoOver(clamped).listFiltered(
      { sort: "created_desc" },
      { first: 500 },
      TENANT_A,
      clamped.prisma,
    );
    expect(findManyArgs(clamped).take).toBe(101);
  });

  it("no tx → set_config first; with tx → reused", async () => {
    const scoped = createRecordingPrisma();
    await repoOver(scoped).listFiltered({ sort: "created_desc" }, {}, TENANT_A);
    expect(scoped.calls.map((call) => call.kind)).toEqual([
      "transaction",
      "raw",
      "delegate",
      "transaction",
    ]);
    const raw = scoped.calls[1];
    expect(raw?.kind === "raw" && raw.values).toEqual([TENANT_A]);

    const reused = createRecordingPrisma();
    await repoOver(reused).listFiltered({ sort: "created_desc" }, {}, TENANT_A, reused.prisma);
    expect(reused.calls.map((call) => call.kind)).toEqual(["delegate"]);
  });
});
