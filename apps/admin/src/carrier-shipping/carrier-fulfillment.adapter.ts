import type { FulfillmentController } from "@platform/fulfillment";
import type { ShippableOrder, ShipCode } from "./ports";

type Ready =
  | { ok: true; fulfillmentOrderId: string; status: string; trackingNumber?: string }
  | { ok: false; code: ShipCode; httpStatus: number };
type Response = Awaited<ReturnType<FulfillmentController["ensureCarrierTarget"]>>;

/**
 * Refusal codes Fulfillment answers that the carrier path hands on VERBATIM (single route, bulk results,
 * localized web copy). Everything else keeps the old `ORDER_NOT_SHIPPABLE` fallback — notably
 * `ORDER_NOT_OPEN` (cancelled / closed), which reuses the existing "cancelled, closed or already shipped" copy.
 */
const PROPAGATED_CODES: ReadonlySet<string> = new Set([
  "STOCK_NOT_RESERVED",
  "SHIPMENT_IN_PROGRESS",
  "CARRIER_PARTIAL_UNSUPPORTED",
  "LEGACY_FULFILMENT_AMBIGUOUS",
]);

function failure(response: Response): Ready {
  if (response.status === 404) return { ok: false, code: "ORDER_NOT_FOUND", httpStatus: 404 };
  const message = (response.body as { message?: string }).message ?? "";
  const prefix = /^([A-Z_]+):/.exec(message)?.[1];
  const code =
    prefix !== undefined && PROPAGATED_CODES.has(prefix) ? prefix : "ORDER_NOT_SHIPPABLE";
  return { ok: false, code, httpStatus: 409 };
}
function successful(response: { readonly status: number }): boolean {
  return response.status >= 200 && response.status < 300;
}

export class CarrierFulfillmentAdapter {
  constructor(
    private readonly fulfillment: Pick<
      FulfillmentController,
      | "ensureCarrierTarget"
      | "prepareForCarrier"
      | "attachCarrierShipment"
      | "detachCarrierShipment"
    >,
  ) {}

  /**
   * Whole-order only (Bosta). The target is selected — or created — ATOMICALLY under the Orders lock by
   * Fulfillment (`EnsureCarrierTarget`), never by a newest lookup here. A refusal (a partial or remainder
   * target, a shipped unit, ambiguous legacy data, a closed order) comes back BEFORE prepare, any shipment
   * write, the label/provider call or any COD side effect. That transaction has ended when this returns, so
   * the provider call never runs inside a database transaction, and the rest of the carrier path uses THIS
   * exact fulfilment id.
   */
  async ensureReady(tenantId: string, order: ShippableOrder): Promise<Ready> {
    const target = await this.fulfillment.ensureCarrierTarget({
      tenantId,
      orderRef: order.orderId,
    });
    if (!successful(target)) return failure(target);
    const { fulfillmentOrderId, trackingNumber } = target.body as {
      fulfillmentOrderId: string;
      trackingNumber?: string;
    };
    const prepared = await this.fulfillment.prepareForCarrier({ tenantId, fulfillmentOrderId });
    if (!successful(prepared)) return failure(prepared);
    return {
      ok: true,
      fulfillmentOrderId,
      status: (prepared.body as { status: string }).status,
      ...(trackingNumber === undefined ? {} : { trackingNumber }),
    };
  }

  async attach(
    tenantId: string,
    fulfillmentOrderId: string,
    carrier: string,
    carrierShipmentId: string,
    trackingNumber: string,
  ): Promise<boolean> {
    const response = await this.fulfillment.attachCarrierShipment({
      tenantId,
      fulfillmentOrderId,
      carrier,
      carrierShipmentId,
      trackingNumber,
    });
    return successful(response);
  }
  async detach(
    tenantId: string,
    fulfillmentOrderId: string,
    expectedTrackingNumber?: string,
  ): Promise<boolean> {
    return successful(
      await this.fulfillment.detachCarrierShipment({
        tenantId,
        fulfillmentOrderId,
        ...(expectedTrackingNumber === undefined ? {} : { expectedTrackingNumber }),
      }),
    );
  }
}
