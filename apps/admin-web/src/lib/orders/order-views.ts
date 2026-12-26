import type { OrderView } from "@/lib/api/orders";
import type { OrdersExportContext } from "@/components/orders/orders-export-dialog";
import type { OrderPaymentStatusFilter } from "./payment-filter";

/** Shopify's default views, in Shopify's order (spec §1.1). */
export const ORDER_VIEWS: readonly OrderView[] = [
  "all",
  "unfulfilled",
  "unpaid",
  "open",
  "archived",
];

/** Shopify's orders page size (spec §1.5). */
export const ORDERS_PAGE_SIZE = 50;

/** `?view=` wins; Home's old `?fulfillment=unfulfilled` links read as the Unfulfilled tab; else All. */
export function parseOrderView(params: {
  readonly view?: string;
  readonly fulfillment?: string;
}): OrderView {
  const view = ORDER_VIEWS.find((candidate) => candidate === params.view);
  if (view !== undefined) return view;
  return params.fulfillment === "unfulfilled" ? "unfulfilled" : "all";
}

/** A tab's link: the search, status and tag filters stay, the cursor does not (page 1 of the new tab). */
export function ordersViewHref(
  view: OrderView,
  keep: {
    readonly q?: string | undefined;
    readonly status?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    /** Wave 3b-1a: the payment filter rides along to the other tabs (the Unpaid tab ignores it). */
    readonly paymentStatus?: OrderPaymentStatusFilter | undefined;
  },
): string {
  const params = new URLSearchParams();
  if (view !== "all") params.set("view", view);
  if (keep.q !== undefined && keep.q.length > 0) params.set("q", keep.q);
  if (keep.status !== undefined && keep.status.length > 0) params.set("status", keep.status);
  if (keep.tags !== undefined && keep.tags.length > 0) params.set("tag", keep.tags.join(","));
  if (keep.paymentStatus !== undefined) params.set("paymentStatus", keep.paymentStatus);
  const query = params.toString();
  return query.length > 0 ? `/orders?${query}` : "/orders";
}

/**
 * What the Export button and "Export selected" carry — or `undefined` when this user may not export.
 * `orders:export` belongs to operators and admins, so a viewer (or an unrecognised role) gets no export
 * UI at all rather than a button the API would refuse. Decided on the server, from the session's role.
 */
export function ordersExportContextFor(
  role: string | undefined,
  view: OrderView,
  params: {
    readonly q?: string | undefined;
    readonly status?: string | undefined;
    readonly after?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    /**
     * Wave 3b-1a (R6): the screen filter that is APPLIED (never one the Unpaid tab ignores). The export
     * has no filter-aware backend, so while it is set only an explicit "Selected" export is offered.
     */
    readonly paymentStatus?: OrderPaymentStatusFilter | undefined;
  },
): OrdersExportContext | undefined {
  if (role !== "admin" && role !== "operator") return undefined;
  return {
    view,
    ...(params.q === undefined ? {} : { q: params.q }),
    ...(params.status === undefined ? {} : { status: params.status }),
    ...(params.after === undefined ? {} : { after: params.after }),
    ...(params.tags === undefined || params.tags.length === 0 ? {} : { tags: params.tags }),
    ...(params.paymentStatus === undefined ? {} : { paymentStatus: params.paymentStatus }),
    hasFilters:
      Boolean(params.q) ||
      Boolean(params.status) ||
      (params.tags?.length ?? 0) > 0 ||
      params.paymentStatus !== undefined ||
      view !== "all",
  };
}

/** Which order actions this staff member may take — so no one sees a button the API would refuse. */
export interface OrderActionPermissions {
  /** `orders:archive` (operator, admin): Archive / Unarchive, single and bulk. */
  readonly canArchive: boolean;
  /** `fulfillment:create` (operator, admin): bulk "Fulfill items". */
  readonly canFulfill: boolean;
  /** `fulfillment:ship` (operator, admin): the "Mark as shipped" hand-off on the order and fulfillment pages. */
  readonly canShip: boolean;
  /** `orders:request_payment_capture` (operator, admin): bulk "Capture payments". */
  readonly canCapture: boolean;
  /** `payments:confirm_cod_collection` (admin only — money): bulk "Mark cash as received". */
  readonly canMarkCashReceived: boolean;
  /** `orders:cancel` (operator, admin): Cancel order. */
  readonly canCancel: boolean;
  /** `orders:refund` (operator, admin): the refund page. */
  readonly canRefund: boolean;
  /** `orders:edit` (operator, admin): the edit page of an unpaid cash order. */
  readonly canEdit: boolean;
  /** `payments:refund` (admin only — money): checks and settles a refund that is not confirmed. */
  readonly canSettleRefund: boolean;
  /** `orders:edit_note` (operator, admin): the Notes card's pencil. */
  readonly canEditNote: boolean;
  /** `orders:tag` (operator, admin): the Tags card's input and the bulk Add / Remove tags. */
  readonly canTag: boolean;
  /** `orders:comment` (operator, admin): the timeline's comment composer. */
  readonly canComment: boolean;
}

/** A viewer's (and an unknown role's) actions: none. Print packing slips needs only `orders:read`. */
export const NO_ORDER_ACTIONS: OrderActionPermissions = {
  canArchive: false,
  canFulfill: false,
  canShip: false,
  canCapture: false,
  canMarkCashReceived: false,
  canCancel: false,
  canRefund: false,
  canEdit: false,
  canSettleRefund: false,
  canEditNote: false,
  canTag: false,
  canComment: false,
};

/** The role table (packages/auth) for the order actions, decided on the server from the session's role. */
export function orderActionPermissionsFor(role: string | undefined): OrderActionPermissions {
  if (role !== "admin" && role !== "operator") return NO_ORDER_ACTIONS;
  return {
    canArchive: true,
    canFulfill: true,
    canShip: true,
    canCapture: true,
    canMarkCashReceived: role === "admin",
    canCancel: true,
    canRefund: true,
    canEdit: true,
    canSettleRefund: role === "admin",
    canEditNote: true,
    canTag: true,
    canComment: true,
  };
}

/** Which return actions this staff member may take; a parallel set, never part of {@link OrderActionPermissions}. */
export interface ReturnActionPermissions {
  readonly canCreate: boolean;
  readonly canDecide: boolean;
  readonly canIssueRma: boolean;
  readonly canReceive: boolean;
  readonly canInspect: boolean;
  readonly canAccept: boolean;
  readonly canClose: boolean;
  readonly canResolve: boolean;
  /** `payments:refund` (admin only — money), on top of `returns:resolution`. */
  readonly canRefund: boolean;
}

/** A viewer's (and an unknown role's) return actions: none. */
export const NO_RETURN_ACTIONS: ReturnActionPermissions = {
  canCreate: false,
  canDecide: false,
  canIssueRma: false,
  canReceive: false,
  canInspect: false,
  canAccept: false,
  canClose: false,
  canResolve: false,
  canRefund: false,
};

/** The role table (packages/auth) for the return actions, decided on the server. The API's 403 stays final. */
export function returnActionPermissionsFor(role: string | undefined): ReturnActionPermissions {
  if (role !== "admin" && role !== "operator") return NO_RETURN_ACTIONS;
  return {
    canCreate: true,
    canDecide: true,
    canIssueRma: true,
    canReceive: true,
    canInspect: true,
    canAccept: true,
    canClose: true,
    canResolve: true,
    canRefund: role === "admin",
  };
}

/** A `?ids=a,b` list: trimmed, deduped, 1..max ids, else null. */
export function parseOrderIds(raw: string | undefined, max: number): readonly string[] | null {
  if (raw === undefined) return null;
  const ids = [
    ...new Set(
      raw
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];
  return ids.length === 0 || ids.length > max ? null : ids;
}
