import type { ReturnOrderFacts, ReturnOrderLine, ReturnOrdersPort } from "../application/ports";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SeedOrderOptions {
  readonly open?: boolean;
  readonly cancelled?: boolean;
  readonly hasShipmentEvidence?: boolean;
  readonly orderRefAliases?: readonly string[];
}

/**
 * The in-memory {@link ReturnOrdersPort}: EMPTY by default (every order is unknown → 404), so a graph that never
 * seeded an order can never open a return. `seed` registers an order's lines for one tenant. Mirrors the real adapter's
 * contract: a non-UUID ref answers `null`, the ref is trimmed and lowercased, another tenant's order is `null`.
 */
export class InMemoryReturnOrders implements ReturnOrdersPort {
  private readonly orders = new Map<string, ReturnOrderFacts>();

  seed(
    tenantId: string,
    orderRef: string,
    lines: readonly ReturnOrderLine[],
    options: SeedOrderOptions = {},
  ): void {
    const canonical = orderRef.trim().toLowerCase();
    this.orders.set(`${tenantId}:${canonical}`, {
      canonicalRef: canonical,
      open: options.open ?? true,
      cancelled: options.cancelled ?? false,
      hasShipmentEvidence: options.hasShipmentEvidence ?? false,
      orderRefAliases: options.orderRefAliases ?? [canonical],
      lines: lines.map((line) => ({ ...line, orderItemRef: line.orderItemRef.toLowerCase() })),
    });
  }

  lockAndReadInTx(orderRef: string, tenantId: string): Promise<ReturnOrderFacts | null> {
    return this.readInTx(orderRef, tenantId);
  }

  readInTx(orderRef: string, tenantId: string): Promise<ReturnOrderFacts | null> {
    const trimmed = orderRef.trim();
    if (!UUID.test(trimmed)) return Promise.resolve(null);
    return Promise.resolve(this.orders.get(`${tenantId}:${trimmed.toLowerCase()}`) ?? null);
  }
}
