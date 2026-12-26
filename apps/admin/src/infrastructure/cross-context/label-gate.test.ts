import { describe, expect, it } from "vitest";
import { labelGateOf, type LabelGateDeps } from "./label-gate";

/** Wave 3b-4a: what was read before the order lock is not trusted. */

const asked = { tenantId: "t", fulfillmentRef: "f", codAmountMinor: 100, currency: "EGP" };

describe("labelGateOf", () => {
  it("a fulfilment cancelled while the gate waited for the lock is refused, though the sum is the same", async () => {
    let status = "created";
    const deps = {
      fulfilments: {
        findById: () => Promise.resolve({ orderRef: "o", status: { value: status } }),
      },
      orders: {
        findById: () =>
          Promise.resolve({ currency: "EGP", totalAmount: () => ({ amountMinor: 100 }) }),
      },
      // The other writer commits before the lock is given.
      lockOrder: () => {
        status = "cancelled";
        return Promise.resolve({ exists: true, open: true });
      },
    } as unknown as LabelGateDeps;
    expect(await labelGateOf(deps, asked, {})).toBe("changed");
  });
});
