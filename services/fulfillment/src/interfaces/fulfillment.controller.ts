import type {
  AttachCarrierShipment,
  AttachCarrierShipmentInput,
  DetachCarrierShipment,
  DetachCarrierShipmentInput,
  MirrorShipmentStatus,
  MirrorShipmentStatusInput,
  PrepareForCarrierShipment,
} from "../application/carrier-fulfillment.use-cases";
import type {
  CreateFulfillment,
  CreateFulfillmentInput,
} from "../application/create-fulfillment.use-case";
import type {
  EnsureCarrierTarget,
  EnsureCarrierTargetInput,
} from "../application/ensure-carrier-target.use-case";
import type { CreateShipment } from "../application/create-shipment.use-case";
import type {
  AdvanceFulfillment,
  AdvanceFulfillmentInput,
  FulfillmentOrderIdInput,
} from "../application/fulfillment-lifecycle.use-cases";
import type {
  GetFulfillmentById,
  GetFulfillmentByIdInput,
} from "../application/get-fulfillment-by-id.use-case";
import type {
  GetFulfillmentByOrder,
  GetFulfillmentByOrderInput,
} from "../application/get-fulfillment-by-order.use-case";
import type {
  GetAllFulfillmentsByOrders,
  GetAllFulfillmentsByOrdersInput,
} from "../application/get-all-fulfillments-by-orders.use-case";
import type {
  GetFulfillmentsByOrders,
  GetFulfillmentsByOrdersInput,
} from "../application/get-fulfillments-by-orders.use-case";
import type {
  RecordCarrierWebhook,
  RecordCarrierWebhookInput,
} from "../application/record-carrier-webhook.use-case";
import type {
  ListFulfillmentsByOrder,
  ListFulfillmentsByOrderInput,
} from "../application/list-fulfillments-by-order.use-case";
import type {
  MarkFulfillmentShipped,
  MarkFulfillmentShippedInput,
} from "../application/mark-fulfillment-shipped.use-case";
import type { RequestReservation } from "../application/request-reservation.use-case";
import { type ControllerResponse, present } from "./presenter";

export interface FulfillmentControllerDeps {
  readonly createFulfillment: CreateFulfillment;
  readonly ensureCarrierTarget: EnsureCarrierTarget;
  readonly advanceFulfillment: AdvanceFulfillment;
  readonly requestReservation: RequestReservation;
  readonly createShipment: CreateShipment;
  readonly recordCarrierWebhook: RecordCarrierWebhook;
  readonly getFulfillmentByOrder: GetFulfillmentByOrder;
  readonly getFulfillmentsByOrders: GetFulfillmentsByOrders;
  readonly getAllFulfillmentsByOrders: GetAllFulfillmentsByOrders;
  readonly getFulfillmentById: GetFulfillmentById;
  readonly listFulfillmentsByOrder: ListFulfillmentsByOrder;
  readonly markFulfillmentShipped: MarkFulfillmentShipped;
  readonly prepareForCarrierShipment: PrepareForCarrierShipment;
  readonly attachCarrierShipment: AttachCarrierShipment;
  readonly detachCarrierShipment: DetachCarrierShipment;
  readonly mirrorShipmentStatus: MirrorShipmentStatus;
}

/** Framework-agnostic interface boundary for fulfillment use-cases (no HTTP server). */
export class FulfillmentController {
  private readonly deps: FulfillmentControllerDeps;

  constructor(deps: FulfillmentControllerDeps) {
    this.deps = deps;
  }

  async create(input: CreateFulfillmentInput): Promise<ControllerResponse> {
    return present(await this.deps.createFulfillment.execute(input), 201);
  }

  /**
   * Wave 3b-1b-2: the ONE whole-order fulfilment a carrier label may attach to — selected or created
   * atomically under the order lock. Refusals (409): `CARRIER_PARTIAL_UNSUPPORTED`,
   * `LEGACY_FULFILMENT_AMBIGUOUS`, `ORDER_NOT_OPEN`, `FULFILLMENT_NOT_SHIPPABLE`.
   */
  async ensureCarrierTarget(input: EnsureCarrierTargetInput): Promise<ControllerResponse> {
    return present(await this.deps.ensureCarrierTarget.execute(input), 200);
  }

  async advance(input: AdvanceFulfillmentInput): Promise<ControllerResponse> {
    return present(await this.deps.advanceFulfillment.execute(input), 200);
  }

  async reserve(input: FulfillmentOrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.requestReservation.execute(input), 200);
  }

  async ship(input: FulfillmentOrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.createShipment.execute(input), 200);
  }

  async recordWebhook(input: RecordCarrierWebhookInput): Promise<ControllerResponse> {
    return present(await this.deps.recordCarrierWebhook.execute(input), 200);
  }

  async getByOrder(input: GetFulfillmentByOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.getFulfillmentByOrder.execute(input), 200);
  }

  /** Plan 3B: the fulfillment orders of a whole page of orders, in one read. */
  async getByOrders(input: GetFulfillmentsByOrdersInput): Promise<ControllerResponse> {
    return present(await this.deps.getFulfillmentsByOrders.execute(input), 200);
  }

  /**
   * Wave 3b-1b-2: EVERY fulfilment of each order of a page/chunk, grouped per order (oldest first), in one
   * read. The body is a `ReadonlyMap<orderRef, FulfillmentOrder[]>` (in-process seam, like `orderAnnotations`).
   */
  async getAllByOrders(input: GetAllFulfillmentsByOrdersInput): Promise<ControllerResponse> {
    return present(await this.deps.getAllFulfillmentsByOrders.execute(input), 200);
  }

  /** "Mark as shipped": a manual hand-off by the merchant — no carrier, no invented label or tracking. */
  async markShipped(input: MarkFulfillmentShippedInput): Promise<ControllerResponse> {
    return present(await this.deps.markFulfillmentShipped.execute(input), 200);
  }

  /** One fulfilment by id (tenant-scoped; another tenant's id is a 404). */
  async getById(input: GetFulfillmentByIdInput): Promise<ControllerResponse> {
    return present(await this.deps.getFulfillmentById.execute(input), 200);
  }

  /** Every fulfilment of an order, oldest first. */
  async listByOrder(input: ListFulfillmentsByOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.listFulfillmentsByOrder.execute(input), 200);
  }

  /** Local carriers (spec 9a.3): reserve, pick and pack in one call, ending at `packing_completed`. */
  async prepareForCarrier(input: FulfillmentOrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.prepareForCarrierShipment.execute(input), 200);
  }

  /** Records the carrier label (reference + tracking number); idempotent for the same tracking number. */
  async attachCarrierShipment(input: AttachCarrierShipmentInput): Promise<ControllerResponse> {
    return present(await this.deps.attachCarrierShipment.execute(input), 200);
  }

  /** Voids the label before pickup: back to `packing_completed`. */
  async detachCarrierShipment(input: DetachCarrierShipmentInput): Promise<ControllerResponse> {
    return present(await this.deps.detachCarrierShipment.execute(input), 200);
  }

  /** Mirrors a shipment status onto the fulfillment order (spec 9a.4); never an error for a late scan. */
  async mirrorShipmentStatus(input: MirrorShipmentStatusInput): Promise<ControllerResponse> {
    return present(await this.deps.mirrorShipmentStatus.execute(input), 200);
  }
}
