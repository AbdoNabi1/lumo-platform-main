import type { TransactionClient } from "@platform/db";
import type { WarehouseRepository } from "@platform/inventory";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The registry's id type: a canonical UUID. Inventory stock rows may name a location by ANY nonblank string. */
export const isRegistryId = (value: string): boolean => UUID.test(value);

/** The typed reason a stock location that Returns / the registry cannot name is a review (never answered, never dropped). */
export const UNREPRESENTABLE_LOCATION = "unrepresentable_location" as const;

/** A restock candidate whose item or warehouse id is not a canonical UUID cannot be published or answered. */
export const hasUnrepresentableLocation = (candidate: {
  readonly itemId: string;
  readonly warehouseId: string;
}): boolean => !isRegistryId(candidate.warehouseId) || !isRegistryId(candidate.itemId);

/**
 * Tenant warehouse names for a set of warehouse ids, in the caller's open transaction. Truthfulness over
 * convenience: every asked id is answered, `null` when the registry has no (non-blank) name for it — a missing,
 * blank or unrepresentable id is never an error and never an invented name. A failing read propagates.
 */
export interface WarehouseNameReader {
  namesOf(
    tenantId: string,
    warehouseIds: readonly string[],
    tx: unknown,
  ): Promise<ReadonlyMap<string, string | null>>;
}

const nameOrNull = (name: unknown): string | null =>
  typeof name === "string" && name.trim() !== "" ? name : null;

/** The distinct registry-typed (UUID) ids of a request, canonical lowercase; everything else can only answer `null`. */
const registryIds = (warehouseIds: readonly string[]): string[] => [
  ...new Set(warehouseIds.filter(isRegistryId).map((value) => value.toLowerCase())),
];

/**
 * Production reader: ONE `findMany` (`tenantId` and `id in`) in the caller's transaction for the whole set. A non-UUID
 * id is never sent to the UUID-typed primary key (the database would reject the whole statement); an empty or
 * all-unrepresentable set reads nothing.
 */
export class PrismaWarehouseNameReader implements WarehouseNameReader {
  async namesOf(
    tenantId: string,
    warehouseIds: readonly string[],
    tx: unknown,
  ): Promise<ReadonlyMap<string, string | null>> {
    const asked = registryIds(warehouseIds);
    const found = new Map<string, string | null>();
    if (asked.length > 0) {
      const rows = await (tx as TransactionClient).warehouse.findMany({
        where: { tenantId, id: { in: asked } },
        select: { id: true, name: true },
      });
      for (const row of rows) found.set(row.id.toLowerCase(), nameOrNull(row.name));
    }
    return answer(warehouseIds, found);
  }
}

/** In-memory twin (the store has no bulk read): the same answers and the same null fallbacks, one lookup per id. */
export class InMemoryWarehouseNameReader implements WarehouseNameReader {
  constructor(private readonly warehouses: Pick<WarehouseRepository, "findById">) {}

  async namesOf(
    tenantId: string,
    warehouseIds: readonly string[],
    tx: unknown,
  ): Promise<ReadonlyMap<string, string | null>> {
    const found = new Map<string, string | null>();
    // the store is keyed by the spelling it was saved with: ask with the first spelling given for each distinct id
    const spelled = new Map<string, string>();
    for (const warehouseId of warehouseIds.filter(isRegistryId)) {
      if (!spelled.has(warehouseId.toLowerCase()))
        spelled.set(warehouseId.toLowerCase(), warehouseId);
    }
    for (const [canonical, warehouseId] of spelled) {
      const warehouse = await this.warehouses.findById(warehouseId, tenantId, tx);
      found.set(canonical, nameOrNull(warehouse?.name));
    }
    return answer(warehouseIds, found);
  }
}

function answer(
  warehouseIds: readonly string[],
  found: ReadonlyMap<string, string | null>,
): ReadonlyMap<string, string | null> {
  return new Map(
    warehouseIds.map((warehouseId) => [warehouseId, found.get(warehouseId.toLowerCase()) ?? null]),
  );
}
