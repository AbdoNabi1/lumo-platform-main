import { describe, expect, it, vi } from "vitest";
import type { FulfillmentController } from "@platform/fulfillment";
import type { Logger } from "@platform/utils";
import { OrdersFulfillmentCancelAdapter } from "./orders-fulfillment-cancel.adapter";

type Fulfillment = Pick<FulfillmentController, "listByOrder" | "advance">;

function logger() {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  log.child.mockReturnValue(log);
  return log as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
}

/** `listByOrder` answers with the fulfillment order entities: their status is a value object with `.value`. */
const entity = (id: string, status: string) => ({
  id: { toString: () => id },
  orderRef: "order-1",
  status: { value: status },
});
function fulfillmentWith(
  rows: readonly { id: string; status: string }[],
  advance = vi.fn().mockResolvedValue({ status: 200 }),
) {
  const fulfillment: Fulfillment = {
    listByOrder: vi.fn().mockResolvedValue({
      status: 200,
      body: rows.map((row) => entity(row.id, row.status)),
    }),
    advance,
  };
  return { fulfillment, advance };
}
const cancelOf = (fulfillmentOrderId: string) => ({
  tenantId: "tenant-a",
  fulfillmentOrderId,
  toStatus: "cancelled",
});
const run = (fulfillment: Fulfillment, log = logger()) =>
  new OrdersFulfillmentCancelAdapter(fulfillment, log).cancelOpenFulfillment("order-1", "tenant-a");

describe("OrdersFulfillmentCancelAdapter (G-130: cancel a cancelled order's open fulfillments)", () => {
  it.each(["created", "confirmed", "failed"])(
    "cancels a fulfillment order that is %s, through Fulfillment's own transition",
    async (status) => {
      const { fulfillment, advance } = fulfillmentWith([{ id: "fo-1", status }]);

      await run(fulfillment);

      expect(fulfillment.listByOrder).toHaveBeenCalledWith({
        tenantId: "tenant-a",
        orderRef: "order-1",
      });
      expect(advance).toHaveBeenCalledTimes(1);
      expect(advance).toHaveBeenCalledWith(cancelOf("fo-1"));
    },
  );

  it.each([
    "picking_started",
    "packing_completed",
    "shipment_dispatched",
    "delivered",
    "cancelled",
    "closed",
  ])(
    "leaves a fulfillment order that is already %s alone, and says so when it is still moving",
    async (status) => {
      const { fulfillment, advance } = fulfillmentWith([{ id: "fo-1", status }]);
      const log = logger();

      await run(fulfillment, log);

      expect(advance).not.toHaveBeenCalled();
      const stillMoving = !["cancelled", "closed", "delivered"].includes(status);
      expect(log.warn).toHaveBeenCalledTimes(stillMoving ? 1 : 0);
    },
  );

  it("two created partials: BOTH are cancelled (not only the newest)", async () => {
    const { fulfillment, advance } = fulfillmentWith([
      { id: "fo-1", status: "created" },
      { id: "fo-2", status: "created" },
    ]);

    await run(fulfillment);

    expect(
      advance.mock.calls.map(
        ([input]) => (input as { fulfillmentOrderId: string }).fulfillmentOrderId,
      ),
    ).toEqual(["fo-1", "fo-2"]);
    expect(advance).toHaveBeenCalledWith(cancelOf("fo-1"));
    expect(advance).toHaveBeenCalledWith(cancelOf("fo-2"));
  });

  it("created + confirmed + failed partials are all cancelled", async () => {
    const { fulfillment, advance } = fulfillmentWith([
      { id: "fo-1", status: "failed" },
      { id: "fo-2", status: "confirmed" },
      { id: "fo-3", status: "created" },
    ]);

    await run(fulfillment);

    expect(advance).toHaveBeenCalledTimes(3);
  });

  it("mixed dispatched + created: only the created one is cancelled, the dispatched one is warned about and never touched", async () => {
    const { fulfillment, advance } = fulfillmentWith([
      { id: "fo-dispatched", status: "shipment_dispatched" },
      { id: "fo-remainder", status: "created" },
    ]);
    const log = logger();

    await run(fulfillment, log);

    expect(advance).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledWith(cancelOf("fo-remainder"));
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[1]).toEqual({
      orderId: "order-1",
      status: "shipment_dispatched",
    });
  });

  it("a dispatched / delivered / returned / closed history alongside nothing cancellable cancels nothing", async () => {
    const { fulfillment, advance } = fulfillmentWith([
      { id: "a", status: "shipment_dispatched" },
      { id: "b", status: "delivered" },
      { id: "c", status: "returned" },
      { id: "d", status: "closed" },
      { id: "e", status: "cancelled" },
    ]);
    const log = logger();

    await run(fulfillment, log);

    expect(advance).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1); // only the dispatched (still moving) one
  });

  it("one refused cancellation (non-200) does not suppress the next eligible attempt", async () => {
    const advance = vi
      .fn()
      .mockResolvedValueOnce({ status: 409, body: { message: "for guest@x.com" } })
      .mockResolvedValue({ status: 200 });
    const { fulfillment } = fulfillmentWith(
      [
        { id: "fo-1", status: "created" },
        { id: "fo-2", status: "created" },
      ],
      advance,
    );
    const log = logger();

    await run(fulfillment, log);

    expect(advance).toHaveBeenCalledTimes(2);
    expect(advance).toHaveBeenLastCalledWith(cancelOf("fo-2"));
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("guest@x.com");
  });

  it("one THROWING cancellation does not suppress the next eligible attempt either", async () => {
    const advance = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ status: 200 });
    const { fulfillment } = fulfillmentWith(
      [
        { id: "fo-1", status: "confirmed" },
        { id: "fo-2", status: "created" },
      ],
      advance,
    );
    const log = logger();

    await expect(run(fulfillment, log)).resolves.toBeUndefined();

    expect(advance).toHaveBeenCalledTimes(2);
    expect(advance).toHaveBeenLastCalledWith(cancelOf("fo-2"));
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("a failed list read is 'unavailable' (a warning with ids only), NOT 'nothing to cancel', and nothing is attempted", async () => {
    const fulfillment: Fulfillment = {
      listByOrder: vi.fn().mockResolvedValue({ status: 503, body: { message: "guest@x.com" } }),
      advance: vi.fn(),
    };
    const log = logger();

    await run(fulfillment, log);

    expect(fulfillment.advance).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]?.[0])).toContain("unavailable");
    expect(log.warn.mock.calls[0]?.[1]).toEqual({ orderId: "order-1", status: 503 });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("guest@x.com");
  });

  it("an empty list (200 []) is 'nothing to cancel': silent", async () => {
    const { fulfillment, advance } = fulfillmentWith([]);
    const log = logger();

    await run(fulfillment, log);

    expect(advance).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs and carries on when Fulfillment refuses, with ids only", async () => {
    const refused = vi
      .fn()
      .mockResolvedValue({ status: 409, body: { message: "for guest@x.com" } });
    const log = logger();

    await run(fulfillmentWith([{ id: "fo-1", status: "created" }], refused).fulfillment, log);

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("guest@x.com");
  });

  it("never throws, even when listing throws: 'unavailable', nothing attempted", async () => {
    const throwing: Fulfillment = {
      listByOrder: vi.fn().mockRejectedValue(new Error("boom")),
      advance: vi.fn(),
    };
    const log = logger();

    await expect(run(throwing, log)).resolves.toBeUndefined();

    expect(throwing.advance).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0]?.[0])).toContain("unavailable");
  });
});
