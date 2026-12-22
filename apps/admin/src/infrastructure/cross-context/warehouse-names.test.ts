import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWarehouseNameReader, PrismaWarehouseNameReader } from "./warehouse-names";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "tenant-a";
const TX = { tx: true };
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const W1 = id(0x101);
const W2 = id(0x102);
const W3 = id(0x103);

const prismaTx = (rows: readonly { id: string; name: string }[]) => {
  const findMany = vi.fn(async (_args: unknown) => rows);
  return { tx: { warehouse: { findMany } }, findMany };
};

describe("PrismaWarehouseNameReader — ONE tenant-bound bulk lookup in the caller's transaction", () => {
  it("resolves several warehouses with a single findMany (tenant predicate, id in, names only)", async () => {
    const { tx, findMany } = prismaTx([
      { id: W1, name: "Cairo" },
      { id: W2, name: "Alexandria" },
    ]);
    const names = await new PrismaWarehouseNameReader().namesOf(TENANT, [W1, W2], tx);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: { in: [W1, W2] } },
      select: { id: true, name: true },
    });
    expect(names.get(W1)).toBe("Cairo");
    expect(names.get(W2)).toBe("Alexandria");
  });

  it("an empty set reads nothing", async () => {
    const { tx, findMany } = prismaTx([]);
    const names = await new PrismaWarehouseNameReader().namesOf(TENANT, [], tx);
    expect(findMany).not.toHaveBeenCalled();
    expect(names.size).toBe(0);
  });

  it("a duplicated id (any case) is asked once; the answer is keyed by the id the caller asked with", async () => {
    const { tx, findMany } = prismaTx([{ id: W1, name: "Cairo" }]);
    const upper = W1.toUpperCase();
    const names = await new PrismaWarehouseNameReader().namesOf(TENANT, [W1, upper, W1], tx);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { id: { in: [W1] } } });
    expect(names.get(W1)).toBe("Cairo");
    expect(names.get(upper)).toBe("Cairo");
  });

  it("a registered-less UUID, a blank name and a missing row all fall back to null (never a throw, never an invented name)", async () => {
    const { tx } = prismaTx([
      { id: W1, name: "   " },
      { id: W2, name: "Alexandria" },
    ]);
    const names = await new PrismaWarehouseNameReader().namesOf(TENANT, [W1, W2, W3], tx);
    expect(names.get(W1)).toBeNull();
    expect(names.get(W2)).toBe("Alexandria");
    expect(names.get(W3)).toBeNull();
    expect(names.has(W3)).toBe(true);
  });

  it("a NON-UUID id never reaches the UUID-typed registry column: it is null, and a set of only such ids reads nothing", async () => {
    const mixed = prismaTx([{ id: W1, name: "Cairo" }]);
    const names = await new PrismaWarehouseNameReader().namesOf(
      TENANT,
      ["wh-legacy-1", W1, "not a uuid"],
      mixed.tx,
    );
    expect(mixed.findMany).toHaveBeenCalledTimes(1);
    expect(mixed.findMany.mock.calls[0]?.[0]).toMatchObject({ where: { id: { in: [W1] } } });
    expect(names.get("wh-legacy-1")).toBeNull();
    expect(names.get("not a uuid")).toBeNull();
    expect(names.get(W1)).toBe("Cairo");

    const only = prismaTx([]);
    const none = await new PrismaWarehouseNameReader().namesOf(TENANT, ["wh-legacy-1"], only.tx);
    expect(only.findMany).not.toHaveBeenCalled();
    expect(none.get("wh-legacy-1")).toBeNull();
  });

  it("a registry read failure propagates (the caller's transaction may be aborted)", async () => {
    const failure = new Error("db down");
    const tx = {
      warehouse: {
        findMany: vi.fn(async () => {
          throw failure;
        }),
      },
    };
    await expect(new PrismaWarehouseNameReader().namesOf(TENANT, [W1], tx)).rejects.toBe(failure);
  });
});

describe("InMemoryWarehouseNameReader — the memory twin over the warehouse repository", () => {
  const repo = (names: Record<string, string | null>) => {
    const findById = vi.fn(async (warehouseId: string, _tenant: string, _tx?: unknown) => {
      const name = names[warehouseId];
      return name === undefined ? null : { name: name ?? "" };
    });
    return { findById };
  };

  it("resolves tenant names with the same null fallbacks and never asks for an empty or non-UUID id", async () => {
    const warehouses = repo({ [W1]: "Cairo", [W2]: null });
    const reader = new InMemoryWarehouseNameReader(warehouses as never);
    const names = await reader.namesOf(TENANT, [W1, W2, W3, "wh-legacy-1", W1], TX);
    expect(names.get(W1)).toBe("Cairo");
    expect(names.get(W2)).toBeNull();
    expect(names.get(W3)).toBeNull();
    expect(names.get("wh-legacy-1")).toBeNull();
    expect(warehouses.findById.mock.calls.map((call) => call[0]).sort()).toEqual([W1, W2, W3]);
    expect(warehouses.findById).toHaveBeenCalledWith(W1, TENANT, TX);

    warehouses.findById.mockClear();
    expect((await reader.namesOf(TENANT, [], TX)).size).toBe(0);
    expect(warehouses.findById).not.toHaveBeenCalled();
  });
});
