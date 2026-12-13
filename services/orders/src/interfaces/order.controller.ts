import type {
  CreateOrderFromCheckout,
  CreateOrderFromCheckoutInput,
} from "../application/create-order-from-checkout.use-case";
import type {
  CompleteDraftFromCheckout,
  CompleteDraftFromCheckoutInput,
  CreateDraftOrder,
  CreateDraftOrderInput,
  DeleteDraftOrder,
  DraftOrderIdInput,
  GetDraftOrder,
  ListDraftOrders,
  ListDraftOrdersInput,
  MarkDraftInvoiceSent,
  SetDraftCheckout,
  SetDraftCheckoutInput,
  UpdateDraftOrder,
  UpdateDraftOrderInput,
} from "../application/draft-orders.use-cases";
import type {
  FindOrderByCheckoutRef,
  FindOrderByCheckoutRefInput,
} from "../application/find-order-by-checkout-ref.use-case";
import type { GetOrder, GetOrderInput } from "../application/get-order.use-case";
import type {
  GetOrderLinesByIds,
  GetOrderLinesByIdsInput,
} from "../application/get-order-lines-by-ids.use-case";
import type { GetSalesSummary } from "../application/get-sales-summary.use-case";
import type { SalesSummaryInput } from "../application/sales-summary";
import type { ListOrders, ListOrdersInput } from "../application/list-orders.use-case";
import type { MarkOrderPaid, MarkOrderPaidInput } from "../application/mark-order-paid.use-case";
import type {
  AddOrderTags,
  ArchiveOrders,
  ArchiveOrdersInput,
  ChangeOrderTagsInput,
  GetOrderAnnotations,
  GetOrderAnnotationsInput,
  RemoveOrderTags,
  SuggestOrderTags,
  SuggestOrderTagsInput,
  UnarchiveOrders,
  UpdateOrderNote,
  UpdateOrderNoteInput,
} from "../application/order-annotations.use-cases";
import type {
  AddOrderComment,
  AddOrderCommentInput,
  DeleteOrderComment,
  DeleteOrderCommentInput,
  EditOrderComment,
  EditOrderCommentInput,
  ListOrderTimeline,
  ListOrderTimelineInput,
} from "../application/order-timeline.use-cases";
import type {
  AdvanceOrder,
  AdvanceOrderInput,
  OrderIdInput,
  RequestFulfillment,
  RequestPaymentCapture,
} from "../application/order-lifecycle.use-cases";
import type { PlaceOrder, PlaceOrderInput } from "../application/place-order.use-case";
import type {
  RecordCheckoutPayment,
  RecordCheckoutPaymentInput,
} from "../application/record-checkout-payment.use-case";
import type { RefundOrder, RefundOrderInput } from "../application/refund-order.use-case";
import type {
  RecordOrderRefund,
  RecordOrderRefundInput,
} from "../application/record-order-refund.use-case";
import type {
  ListOrderRefunds,
  ListOrderRefundsInput,
} from "../application/list-order-refunds.use-case";
import type {
  GetOrderRefundTotals,
  GetOrderRefundTotalsInput,
} from "../application/get-order-refund-totals.use-case";
import { type ControllerResponse, present } from "./presenter";

export interface OrderControllerDeps {
  readonly placeOrder: PlaceOrder;
  readonly markOrderPaid: MarkOrderPaid;
  readonly refundOrder: RefundOrder;
  readonly recordOrderRefund: RecordOrderRefund;
  readonly listOrderRefunds: ListOrderRefunds;
  readonly getOrderRefundTotals: GetOrderRefundTotals;
  readonly createOrderFromCheckout: CreateOrderFromCheckout;
  readonly advanceOrder: AdvanceOrder;
  readonly requestPaymentCapture: RequestPaymentCapture;
  readonly requestFulfillment: RequestFulfillment;
  readonly recordCheckoutPayment: RecordCheckoutPayment;
  readonly getOrder: GetOrder;
  readonly getOrderLinesByIds: GetOrderLinesByIds;
  readonly findOrderByCheckoutRef: FindOrderByCheckoutRef;
  readonly listOrders: ListOrders;
  readonly getSalesSummary: GetSalesSummary;
  readonly archiveOrders: ArchiveOrders;
  readonly unarchiveOrders: UnarchiveOrders;
  readonly getOrderAnnotations: GetOrderAnnotations;
  readonly updateOrderNote: UpdateOrderNote;
  readonly addOrderTags: AddOrderTags;
  readonly removeOrderTags: RemoveOrderTags;
  readonly suggestOrderTags: SuggestOrderTags;
  readonly addOrderComment: AddOrderComment;
  readonly editOrderComment: EditOrderComment;
  readonly deleteOrderComment: DeleteOrderComment;
  readonly listOrderTimeline: ListOrderTimeline;
  readonly createDraftOrder: CreateDraftOrder;
  readonly updateDraftOrder: UpdateDraftOrder;
  readonly deleteDraftOrder: DeleteDraftOrder;
  readonly getDraftOrder: GetDraftOrder;
  readonly listDraftOrders: ListDraftOrders;
  readonly markDraftInvoiceSent: MarkDraftInvoiceSent;
  readonly setDraftCheckout: SetDraftCheckout;
  readonly completeDraftFromCheckout: CompleteDraftFromCheckout;
}

/** Framework-agnostic interface boundary for order use-cases (no HTTP server). */
export class OrderController {
  private readonly deps: OrderControllerDeps;

  constructor(deps: OrderControllerDeps) {
    this.deps = deps;
  }

  async place(input: PlaceOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.placeOrder.execute(input), 201);
  }

  async markPaid(input: MarkOrderPaidInput): Promise<ControllerResponse> {
    return present(await this.deps.markOrderPaid.execute(input), 200);
  }

  async refund(input: RefundOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.refundOrder.execute(input), 200);
  }

  async recordRefund(input: RecordOrderRefundInput): Promise<ControllerResponse> {
    return present(await this.deps.recordOrderRefund.execute(input), 200);
  }

  async orderRefunds(input: ListOrderRefundsInput): Promise<ControllerResponse> {
    return present(await this.deps.listOrderRefunds.execute(input), 200);
  }

  async refundTotals(input: GetOrderRefundTotalsInput): Promise<ControllerResponse> {
    return present(await this.deps.getOrderRefundTotals.execute(input), 200);
  }

  async createFromCheckout(input: CreateOrderFromCheckoutInput): Promise<ControllerResponse> {
    return present(await this.deps.createOrderFromCheckout.execute(input), 201);
  }

  async advance(input: AdvanceOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.advanceOrder.execute(input), 200);
  }

  async requestPaymentCapture(input: OrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.requestPaymentCapture.execute(input), 200);
  }

  async requestFulfillment(input: OrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.requestFulfillment.execute(input), 200);
  }

  /** Links the payment Payments opened for a checkout order to that order (closes G-121). */
  async recordCheckoutPayment(input: RecordCheckoutPaymentInput): Promise<ControllerResponse> {
    return present(await this.deps.recordCheckoutPayment.execute(input), 200);
  }

  async getOrder(input: GetOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.getOrder.execute(input), 200);
  }

  /**
   * Wave 3b-1b-2: the lines of many orders in one read (a `ReadonlyMap<orderId, OrderLineSummary[]>`
   * body, in-process like `orderAnnotations`). Home's fulfilment count has ids only.
   */
  async orderLinesOfOrders(input: GetOrderLinesByIdsInput): Promise<ControllerResponse> {
    return present(await this.deps.getOrderLinesByIds.execute(input), 200);
  }

  /**
   * The live (not cancelled) order placed for a checkout session: 200 with it, 404 when there is none.
   * Checkout asks before creating an order, so a retry reuses the one that exists.
   */
  async findByCheckoutRef(input: FindOrderByCheckoutRefInput): Promise<ControllerResponse> {
    return present(await this.deps.findOrderByCheckoutRef.execute(input), 200);
  }

  async listOrders(input: ListOrdersInput): Promise<ControllerResponse> {
    return present(await this.deps.listOrders.execute(input), 200);
  }

  /** The dashboard's sales figures for one range (Plan 3D); a read model, nothing is written. */
  async salesSummary(input: SalesSummaryInput): Promise<ControllerResponse> {
    return present(await this.deps.getSalesSummary.execute(input), 200);
  }

  /** Order operations Part 1: Shopify's Archive (outside the aggregate; idempotent). */
  async archiveOrders(input: ArchiveOrdersInput): Promise<ControllerResponse> {
    return present(await this.deps.archiveOrders.execute(input), 200);
  }

  async unarchiveOrders(input: ArchiveOrdersInput): Promise<ControllerResponse> {
    return present(await this.deps.unarchiveOrders.execute(input), 200);
  }

  /** The annotations of a page of orders, in one read (body: `ReadonlyMap<string, OrderAnnotations>`). */
  async orderAnnotations(input: GetOrderAnnotationsInput): Promise<ControllerResponse> {
    return present(await this.deps.getOrderAnnotations.execute(input), 200);
  }

  /** Part 2: the order note (outside the aggregate; writes its `note_changed` line). */
  async updateOrderNote(input: UpdateOrderNoteInput): Promise<ControllerResponse> {
    return present(await this.deps.updateOrderNote.execute(input), 200);
  }

  async addOrderTags(input: ChangeOrderTagsInput): Promise<ControllerResponse> {
    return present(await this.deps.addOrderTags.execute(input), 200);
  }

  async removeOrderTags(input: ChangeOrderTagsInput): Promise<ControllerResponse> {
    return present(await this.deps.removeOrderTags.execute(input), 200);
  }

  async suggestOrderTags(input: SuggestOrderTagsInput): Promise<ControllerResponse> {
    return present(await this.deps.suggestOrderTags.execute(input), 200);
  }

  async addOrderComment(input: AddOrderCommentInput): Promise<ControllerResponse> {
    return present(await this.deps.addOrderComment.execute(input), 201);
  }

  async editOrderComment(input: EditOrderCommentInput): Promise<ControllerResponse> {
    return present(await this.deps.editOrderComment.execute(input), 200);
  }

  async deleteOrderComment(input: DeleteOrderCommentInput): Promise<ControllerResponse> {
    return present(await this.deps.deleteOrderComment.execute(input), 200);
  }

  /** The order's staff timeline (body: `readonly OrderTimelineEntry[]`, newest first, ≤ 200). */
  async orderTimeline(input: ListOrderTimelineInput): Promise<ControllerResponse> {
    return present(await this.deps.listOrderTimeline.execute(input), 200);
  }

  /** Order operations Part 4: drafts (authorization is the caller's — `DraftOrdersAdminController`). */
  async createDraftOrder(input: CreateDraftOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.createDraftOrder.execute(input), 201);
  }

  async updateDraftOrder(input: UpdateDraftOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.updateDraftOrder.execute(input), 200);
  }

  async deleteDraftOrder(input: DraftOrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.deleteDraftOrder.execute(input), 200);
  }

  async getDraftOrder(input: DraftOrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.getDraftOrder.execute(input), 200);
  }

  async listDraftOrders(input: ListDraftOrdersInput): Promise<ControllerResponse> {
    return present(await this.deps.listDraftOrders.execute(input), 200);
  }

  async markDraftInvoiceSent(input: DraftOrderIdInput): Promise<ControllerResponse> {
    return present(await this.deps.markDraftInvoiceSent.execute(input), 200);
  }

  async setDraftCheckout(input: SetDraftCheckoutInput): Promise<ControllerResponse> {
    return present(await this.deps.setDraftCheckout.execute(input), 200);
  }

  async completeDraftFromCheckout(
    input: CompleteDraftFromCheckoutInput,
  ): Promise<ControllerResponse> {
    return present(await this.deps.completeDraftFromCheckout.execute(input), 200);
  }
}
