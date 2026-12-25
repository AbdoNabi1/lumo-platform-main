import type { RefundedUnits } from "./order-item";
import { isOrderRefundUuid } from "./order-refund-record";

/**
 * `open`: staff asked for it and the money's outcome is not known yet. `done`: the refund was paid.
 * `void`: it is proven unpaid. A paid refund always wins, so `void` may still become `done`; `done` is final.
 */
export const REFUND_REQUEST_STATES = ["open", "done", "void"] as const;
export type RefundRequestState = (typeof REFUND_REQUEST_STATES)[number];

/** An open request may have been paid, so nobody ships or returns its units meanwhile. */
export const REFUND_STATES_HOLDING_UNITS = [
  "open",
  "done",
] as const satisfies readonly RefundRequestState[];

/** Where the refunded units are: not shipped yet, or already with the customer. */
export const REFUND_LINE_SOURCES = ["unfulfilled", "fulfilled"] as const;
export type RefundLineSource = (typeof REFUND_LINE_SOURCES)[number];

export const REFUND_REASON_MAX = 500;

/** Where units the customer sends back are put, and how many really went back. */
export interface RefundLineRestock {
  /** The stock row they left from (Inventory's id). */
  readonly itemId: string;
  readonly warehouseId: string;
  /** `null` until the refund is paid; 0 = the stock could not take them, staff adjust it by hand. */
  readonly quantity: number | null;
}

export interface OrderRefundRequestLine {
  readonly orderItemId: string;
  readonly from: RefundLineSource;
  readonly quantity: number;
  /** The suggested share of the amount; the money that moves is the request's `amountMinor`. */
  readonly amountMinor: number;
  /** Absent: the units are not put back in stock. Only for units already with the customer. */
  readonly restock?: RefundLineRestock | undefined;
}

/**
 * What staff chose for one refund of an order, stored BEFORE any money moves. Never proof that money moved:
 * that is `OrderRefundRecord`. Joined to the Payments refund by `refundKey`.
 */
export interface OrderRefundRequest {
  /** The client's attempt id. */
  readonly id: string;
  readonly orderId: string;
  readonly refundKey: string;
  readonly state: RefundRequestState;
  readonly amountMinor: number;
  readonly shippingMinor: number;
  readonly currency: string;
  /** A staff note. Never shown or mailed to the customer. */
  readonly reason: string | null;
  readonly notifyCustomer: boolean;
  readonly actorId: string;
  readonly createdAt: Date;
  readonly settledAt: Date | null;
  readonly lines: readonly OrderRefundRequestLine[];
}

const lineKey = (line: OrderRefundRequestLine): string =>
  JSON.stringify([line.orderItemId.toLowerCase(), line.from]);

const restockIsNew = ({ from, restock }: OrderRefundRequestLine): boolean =>
  restock === undefined ||
  (from === "fulfilled" &&
    isOrderRefundUuid(restock.itemId) &&
    restock.warehouseId.length > 0 &&
    restock.quantity === null);

const wholeFrom = (value: number, least: number): boolean =>
  Number.isSafeInteger(value) && value >= least;

/** Throws on a request the table would refuse; a new request is always `open`. */
export function assertNewRefundRequest(request: OrderRefundRequest): void {
  const { reason, lines } = request;
  if (
    !isOrderRefundUuid(request.id) ||
    !isOrderRefundUuid(request.orderId) ||
    request.refundKey.length === 0 ||
    request.state !== "open" ||
    request.settledAt !== null ||
    !wholeFrom(request.amountMinor, 1) ||
    !wholeFrom(request.shippingMinor, 0) ||
    request.currency.length !== 3 ||
    (reason !== null && (reason.length === 0 || reason.length > REFUND_REASON_MAX)) ||
    request.actorId.trim().length === 0 ||
    lines.some(
      (line) =>
        !isOrderRefundUuid(line.orderItemId) ||
        !REFUND_LINE_SOURCES.includes(line.from) ||
        !wholeFrom(line.quantity, 1) ||
        !wholeFrom(line.amountMinor, 0) ||
        !restockIsNew(line),
    ) ||
    new Set(lines.map(lineKey)).size !== lines.length
  ) {
    throw new Error("Invalid order refund request");
  }
}

/**
 * Whether two requests ask for the same refund, whoever sent them and whenever: a repeat of one attempt
 * must match what was stored. The suggested line amounts are derived, so they are not compared.
 */
export function sameRefundRequest(a: OrderRefundRequest, b: OrderRefundRequest): boolean {
  const content = (request: OrderRefundRequest): string =>
    JSON.stringify([
      request.orderId.toLowerCase(),
      request.amountMinor,
      request.shippingMinor,
      request.currency,
      request.reason,
      request.notifyCustomer,
      request.lines
        .map((line) => {
          const back = line.restock?.itemId.toLowerCase() ?? "";
          return `${lineKey(line)}:${String(line.quantity)}:${back}`;
        })
        .sort(),
    ]);
  return content(a) === content(b);
}

/** The state a request may move to `to` from. */
export function refundRequestMayMove(from: RefundRequestState, to: "done" | "void"): boolean {
  return to === "done" ? from !== "done" : from === "open";
}

/** The units one order's refunds took, by line id: every request that is not proven unpaid, or only `states`. */
export function refundedUnitsOf(
  requests: readonly {
    readonly state: RefundRequestState;
    readonly lines: readonly Pick<OrderRefundRequestLine, "orderItemId" | "from" | "quantity">[];
  }[],
  states: readonly RefundRequestState[] = REFUND_STATES_HOLDING_UNITS,
): ReadonlyMap<string, RefundedUnits> {
  const units = new Map<string, RefundedUnits>();
  for (const { state, lines } of requests) {
    if (!states.includes(state)) continue;
    for (const { orderItemId, from, quantity } of lines) {
      const known = units.get(orderItemId) ?? { unfulfilled: 0, fulfilled: 0 };
      units.set(orderItemId, { ...known, [from]: known[from] + quantity });
    }
  }
  return units;
}
