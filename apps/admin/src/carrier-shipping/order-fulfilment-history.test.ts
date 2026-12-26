import { describe, expect, it, vi } from "vitest";
import { OrderFulfilmentHistory } from "./order-fulfilment-history";

/** Every fulfilment the order ever had, whatever became of it: a label reference is counted over all of them. */
describe("OrderFulfilmentHistory", () => {
  const fulfilment = (id: string) => ({ id: { toString: () => id } });

  it("lists cancelled work and old spellings of the order ref, read in one transaction of the shop", async () => {
    const tx = {};
    const tenants: string[] = [];
    const aliasesOf = vi.fn().mockResolvedValue(["o-1", " O-1"]);
    const findAllByOrderRefs = vi.fn().mockResolvedValue(
      new Map([
        ["o-1", [fulfilment("f-1"), fulfilment("f-2")]],
        [" O-1", [fulfilment("f-old")]],
      ]),
    );
    const history = new OrderFulfilmentHistory({
      tenantUnitOfWork: {
        run: (tenantId, work) => {
          tenants.push(tenantId);
          return work(tx);
        },
      },
      aliases: { aliasesOf },
      fulfilments: { findAllByOrderRefs },
    });

    expect(await history.idsOfOrder("t-1", "o-1")).toEqual(["f-1", "f-2", "f-old"]);
    expect(tenants).toEqual(["t-1"]);
    expect(aliasesOf).toHaveBeenCalledWith("t-1", "o-1", tx);
    expect(findAllByOrderRefs).toHaveBeenCalledWith(["o-1", " O-1"], "t-1", tx);
  });
});
