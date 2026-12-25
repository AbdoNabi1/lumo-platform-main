import { UniqueEntityId } from "@platform/domain";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import {
  FulfillmentStatus,
  type FulfillmentStatusValue,
} from "../domain/value-objects/fulfillment-status";

/** A stored fulfilment in `status`; only its lifecycle matters, so it has no items. */
export const fulfilmentAt = (status: FulfillmentStatusValue): FulfillmentOrder =>
  FulfillmentOrder.reconstitute(
    UniqueEntityId.from("00000000-0000-4000-8000-000000000001"),
    "00000000-0000-4000-8000-000000000090",
    [],
    FulfillmentStatus.from(status),
    1,
  );
