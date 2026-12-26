import type { FulfillmentOrderRepository } from "@platform/fulfillment";
import type { TenantUnitOfWork } from "@platform/inventory";
import type { OrderRefAliasReader } from "../infrastructure/cross-context/returns-order-facts.adapter";
import type { CarrierFulfilmentHistory } from "./ports";

export class OrderFulfilmentHistory implements CarrierFulfilmentHistory {
  constructor(
    private readonly deps: {
      readonly tenantUnitOfWork: TenantUnitOfWork;
      readonly aliases: OrderRefAliasReader;
      readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs">;
    },
  ) {}

  idsOfOrder(tenantId: string, orderId: string): Promise<readonly string[]> {
    return this.deps.tenantUnitOfWork.run(tenantId, async (tx) => {
      const refs = await this.deps.aliases.aliasesOf(tenantId, orderId, tx);
      const byRef = await this.deps.fulfilments.findAllByOrderRefs(refs, tenantId, tx);
      return [...byRef.values()].flat().map((fulfilment) => fulfilment.id.toString());
    });
  }
}
