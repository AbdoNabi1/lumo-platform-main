/**
 * Admin-owned private port (wave 3b-1b, T1-C): the human order number of the orders named by the system
 * `order_shipment` rows on a stock-history page, resolved with ONE batched, tenant-scoped lookup per page. Read-only
 * and deliberately narrow: it returns order numbers only — never a customer reference, address, total or status.
 */
export interface OrderNumberReader {
  /**
   * orderId → order number for the ids that resolve to an order of THIS tenant. An id that is unknown, deleted,
   * not a UUID or an order of another tenant is simply ABSENT (the UI then shows "Shipped" without a number or
   * link; a number is never fabricated). At most one query per call; never throws for an unknown id.
   */
  numbers(tenantId: string, orderIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}
