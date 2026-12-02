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
  include: { product: { select: Record<string, unknown> } };
  orderBy: unknown;
  take: number;
}

function findManyArgs(recorder: ReturnType<typeof createRecordingPrisma>): FindManyArgs {
  const call = recorder.delegateCalls().find((entry) => entry.method === "findMany");
  expect(call?.delegate).toBe("productVariant");
  return call?.args as FindManyArgs;
}

describe("PrismaProductRepository.listVariants", () => {
  it("findMany where names tenantId, product.deletedAt null and id gt after", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).listVariants(
      { first: 10, after: fid(0x20) },
      TENANT_A,
      recorder.prisma,
    );
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      product: { deletedAt: null },
      id: { gt: fid(0x20) },
    });

    const first = createRecordingPrisma();
    await repoOver(first).listVariants({ first: 10 }, TENANT_A, first.prisma);
    expect(findManyArgs(first).where).toEqual({ tenantId: TENANT_A, product: { deletedAt: null } });
  });

  it("query becomes OR of sku, barcode and product.name contains insensitive", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).listVariants({ first: 10, query: "blue" }, TENANT_A, recorder.prisma);
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      product: { deletedAt: null },
      OR: [
        { sku: { contains: "blue", mode: "insensitive" } },
        { barcode: { contains: "blue", mode: "insensitive" } },
        { product: { name: { contains: "blue", mode: "insensitive" } } },
      ],
    });
  });

  it("tracked maps to tracksInventory", async () => {
    const tracked = createRecordingPrisma();
    await repoOver(tracked).listVariants({ first: 10, tracked: true }, TENANT_A, tracked.prisma);
    expect(findManyArgs(tracked).where["tracksInventory"]).toBe(true);

    const untracked = createRecordingPrisma();
    await repoOver(untracked).listVariants(
      { first: 10, tracked: false },
      TENANT_A,
      untracked.prisma,
    );
    expect(findManyArgs(untracked).where["tracksInventory"]).toBe(false);

    const either = createRecordingPrisma();
    await repoOver(either).listVariants({ first: 10 }, TENANT_A, either.prisma);
    expect(Object.keys(findManyArgs(either).where)).not.toContain("tracksInventory");
  });

  it("orderBy id asc, take first+1, product select includes every variant id and tracksInventory ordered by id asc", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).listVariants({ first: 25 }, TENANT_A, recorder.prisma);
    const args = findManyArgs(recorder);
    expect(args.orderBy).toEqual({ id: "asc" });
    expect(args.take).toBe(26);
    expect(args.include.product.select).toEqual({
      id: true,
      name: true,
      publishState: true,
      mediaRefs: true,
      variants: { select: { id: true, tracksInventory: true }, orderBy: { id: "asc" } },
    });
  });

  it("no tx → set_config first via readScoped; with tx → reused", async () => {
    const scoped = createRecordingPrisma();
    await repoOver(scoped).listVariants({ first: 10 }, TENANT_A);
    expect(scoped.calls.map((call) => call.kind)).toEqual([
      "transaction",
      "raw",
      "delegate",
      "transaction",
    ]);
    const raw = scoped.calls[1];
    expect(raw?.kind === "raw" && raw.values).toEqual([TENANT_A]);

    const reused = createRecordingPrisma();
    await repoOver(reused).listVariants({ first: 10 }, TENANT_A, reused.prisma);
    expect(reused.calls.map((call) => call.kind)).toEqual(["delegate"]);
  });

  it("maps rows to entries: selection json, status, media, full variant set; unknown policy reads as deny", async () => {
    const recorder = createRecordingPrisma({
      "productVariant.findMany": [
        {
          id: fid(0x11),
          sku: "MUG-RED",
          barcode: null,
          tracksInventory: true,
          inventoryPolicy: "continue",
          selection: { Color: "Red" },
          mediaRef: "asset-9",
          product: {
            id: fid(1),
            name: "Mug",
            publishState: "published",
            mediaRefs: ["asset-1"],
            variants: [
              { id: fid(0x11), tracksInventory: true },
              { id: fid(0x12), tracksInventory: false },
            ],
          },
        },
        {
          id: fid(0x12),
          sku: "MUG-PLAIN",
          barcode: "555",
          tracksInventory: false,
          inventoryPolicy: "weird",
          selection: null,
          mediaRef: null,
          product: {
            id: fid(1),
            name: "Mug",
            publishState: "published",
            mediaRefs: ["asset-1"],
            variants: [
              { id: fid(0x11), tracksInventory: true },
              { id: fid(0x12), tracksInventory: false },
            ],
          },
        },
      ],
    });
    const page = await repoOver(recorder).listVariants({ first: 1 }, TENANT_A, recorder.prisma);
    expect(page.items).toHaveLength(1);
    expect(page.pageInfo).toEqual({ hasNextPage: true, endCursor: fid(0x11) });
    expect(page.items[0]).toEqual({
      productId: fid(1),
      variantId: fid(0x11),
      productName: "Mug",
      selection: { Color: "Red" },
      sku: "MUG-RED",
      barcode: null,
      tracksInventory: true,
      inventoryPolicy: "continue",
      productStatus: "published",
      variantMediaRef: "asset-9",
      productMediaRefs: ["asset-1"],
      productVariants: [
        { id: fid(0x11), tracksInventory: true },
        { id: fid(0x12), tracksInventory: false },
      ],
    });
  });
});
