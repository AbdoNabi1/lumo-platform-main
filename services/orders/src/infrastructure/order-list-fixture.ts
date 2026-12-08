import { Money, UniqueEntityId } from "@platform/domain";
import { Order } from "../domain/order";
import { OrderEvent, type OrderEventType } from "../domain/order-event";
import { OrderItem } from "../domain/order-item";
import type { OrderListQuery } from "../domain/order-repository";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";

/**
 * Order operations Part 1 — ONE fixture and ONE list of expectations that both `InMemoryOrderRepository`
 * and `PrismaOrderRepository` (integration) must satisfy, so the tab predicates cannot drift apart.
 */
export type ListFixtureKey =
  | "openUnpaid"
  | "codPending"
  | "paid"
  | "paymentReceived"
  | "refunded"
  | "cancelled"
  | "closedUnpaid"
  | "archivedUnpaid"
  | "partial"
  | "fullRefundViaRecord"
  | "refundedWithRecord"
  | "createdOnlyPartial"
  | "createdOnlyFull";

interface PlannedOrder {
  readonly key: ListFixtureKey;
  readonly events: readonly OrderEventType[];
  /** The single item's unit price in minor units (default 1000). */
  readonly unitPriceMinor?: number;
  readonly paymentRef?: string;
  readonly recipient?: { readonly name: string; readonly phone: string };
}

const PLAN: readonly PlannedOrder[] = [
  {
    key: "openUnpaid",
    events: ["created", "confirmed", "awaiting_payment"],
    recipient: { name: "Mona Ali", phone: "+201012345678" },
  },
  {
    key: "codPending",
    events: ["created", "confirmed", "awaiting_payment", "payment_requested"],
    paymentRef: "cod-intent",
  },
  { key: "paid", events: ["placed", "paid"] },
  {
    key: "paymentReceived",
    events: ["created", "confirmed", "awaiting_payment", "payment_requested", "payment_received"],
  },
  { key: "refunded", events: ["placed", "paid", "refunded"] },
  { key: "cancelled", events: ["placed", "cancelled"] },
  { key: "closedUnpaid", events: ["created", "confirmed", "closed"] },
  { key: "archivedUnpaid", events: ["created", "confirmed", "awaiting_payment"] },
  // Wave 3b-1a: the order's money record decides these (appended, so earlier orders keep their dates).
  { key: "partial", events: ["placed", "paid"] },
  // Money received before the paid event was recorded: created-only history, fully covered by records.
  { key: "fullRefundViaRecord", events: ["created", "confirmed", "awaiting_payment"] },
  // The legacy refunded event wins: a backfilled record next to it must not make it partial.
  { key: "refundedWithRecord", events: ["placed", "paid", "refunded"] },
  // Wave 3b-1a R3 (Sol T4-A I1): the created-only PAIR, total 10000, no paid event in either history.
  // Records 2500 -> partially_refunded; records 10000 -> refunded. Neither may appear in Unpaid.
  {
    key: "createdOnlyPartial",
    events: ["created", "confirmed", "awaiting_payment"],
    unitPriceMinor: 10_000,
  },
  {
    key: "createdOnlyFull",
    events: ["created", "confirmed", "awaiting_payment"],
    unitPriceMinor: 10_000,
  },
];

/** The lifecycle status (last event) of the created-only pair and of the no-refund pending control. */
export const CREATED_ONLY_LIFECYCLE_STATUS = "awaiting_payment" as const;

/** Recorded completed refunds per fixture order, in minor units (totals: 1000 EGP, the pair 10000). */
export const REFUND_FIXTURE: Readonly<Partial<Record<ListFixtureKey, number>>> = {
  partial: 250,
  fullRefundViaRecord: 1000,
  refundedWithRecord: 400,
  createdOnlyPartial: 2500,
  createdOnlyFull: 10_000,
};

export const ARCHIVED_FIXTURE_KEYS: readonly ListFixtureKey[] = ["archivedUnpaid"];

/** Part 2: the tags each fixture order carries, as typed (the filter is case-insensitive). */
export const TAGGED_FIXTURE: Readonly<Partial<Record<ListFixtureKey, readonly string[]>>> = {
  openUnpaid: ["VIP", "Urgent"],
  paid: ["vip"],
  cancelled: ["urgent"],
};

const DAY = 86_400_000;
/** Order N of the plan is placed N days after this instant (index 2 = "paid" on Oct 3, 10:00 UTC). */
export const FIXTURE_START = new Date("2026-10-01T10:00:00.000Z");
const dayAfterStart = (days: number) => new Date(FIXTURE_START.getTime() + days * DAY);

function must<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("order list fixture: invalid VO");
  return result.value;
}

export interface ListFixtureOrder {
  readonly key: ListFixtureKey;
  readonly order: Order;
}

/** Builds the plan as version-0 aggregates with exactly the planned history (reconstitute validates no transitions). */
export function buildListFixture(nextId: () => string): readonly ListFixtureOrder[] {
  return PLAN.map((plan, index) => {
    const placedAt = dayAfterStart(index);
    const item = OrderItem.create(
      UniqueEntityId.from(nextId()),
      must(
        ProductSnapshot.create(
          nextId(),
          "Toy",
          must(Money.create(plan.unitPriceMinor ?? 1000, "EGP")),
        ),
      ),
      1,
    );
    const address = must(
      AddressSnapshot.create(
        "1 Nile St",
        "Cairo",
        "11511",
        "EG",
        plan.recipient === undefined
          ? undefined
          : { recipientName: plan.recipient.name, phone: plan.recipient.phone },
      ),
    );
    const history = plan.events.map((type, step) =>
      OrderEvent.create(
        UniqueEntityId.from(nextId()),
        type,
        new Date(placedAt.getTime() + step * 60_000),
      ),
    );
    const order = Order.reconstitute(
      UniqueEntityId.from(nextId()),
      must(OrderNumber.create(String(1001 + index))),
      `customer-${plan.key}`,
      "EGP",
      [item],
      address,
      history,
      0,
      plan.paymentRef === undefined ? {} : { paymentRef: plan.paymentRef },
    );
    return { key: plan.key, order };
  });
}

export interface OrderListCase {
  readonly name: string;
  readonly query: (idOf: (key: ListFixtureKey) => string) => OrderListQuery;
  readonly expected: readonly ListFixtureKey[];
}

const ALL_KEYS = PLAN.map((plan) => plan.key);

export const ORDER_LIST_CASES: readonly OrderListCase[] = [
  { name: "no filter lists every order, archived included", query: () => ({}), expected: ALL_KEYS },
  {
    name: "archived: true lists only archived orders",
    query: () => ({ archived: true }),
    expected: ["archivedUnpaid"],
  },
  {
    name: "archived: false hides archived orders",
    query: () => ({ archived: false }),
    expected: ALL_KEYS.filter((key) => key !== "archivedUnpaid"),
  },
  {
    name: "open: true drops cancelled and closed orders",
    query: () => ({ open: true }),
    expected: [
      "openUnpaid",
      "codPending",
      "paid",
      "paymentReceived",
      "refunded",
      "archivedUnpaid",
      "partial",
      "fullRefundViaRecord",
      "refundedWithRecord",
      "createdOnlyPartial",
      "createdOnlyFull",
    ],
  },
  {
    name: "paymentStatus pending is derivePaymentStatus's pending (closed-but-unpaid included)",
    query: () => ({ paymentStatus: "pending" }),
    expected: ["openUnpaid", "codPending", "closedUnpaid", "archivedUnpaid"],
  },
  {
    name: "the Unpaid tab: open, payment pending, not archived",
    query: () => ({ open: true, paymentStatus: "pending", archived: false }),
    expected: ["openUnpaid", "codPending"],
  },
  {
    name: "the Open tab: open, not archived",
    query: () => ({ open: true, archived: false }),
    expected: [
      "openUnpaid",
      "codPending",
      "paid",
      "paymentReceived",
      "refunded",
      "partial",
      "fullRefundViaRecord",
      "refundedWithRecord",
      "createdOnlyPartial",
      "createdOnlyFull",
    ],
  },
  {
    name: "paymentStatus partially_refunded returns only orders whose records do not cover their total",
    query: () => ({ paymentStatus: "partially_refunded" }),
    expected: ["partial", "createdOnlyPartial"],
  },
  {
    name: "partially_refunded combines with a tab's predicates",
    query: () => ({ open: true, archived: false, paymentStatus: "partially_refunded" }),
    expected: ["partial", "createdOnlyPartial"],
  },
  {
    name: "partially_refunded never lists a fully refunded order (record or legacy event)",
    query: (idOf) => ({
      paymentStatus: "partially_refunded",
      ids: [
        idOf("fullRefundViaRecord"),
        idOf("refunded"),
        idOf("refundedWithRecord"),
        idOf("createdOnlyFull"),
      ],
    }),
    expected: [],
  },
  {
    name: "pending excludes an order with a recorded refund even when no payment event exists",
    query: (idOf) => ({
      paymentStatus: "pending",
      ids: [idOf("fullRefundViaRecord"), idOf("openUnpaid")],
    }),
    expected: ["openUnpaid"],
  },
  // Sol T4-A I1: the created-only pair (total 10000, records 2500 / 10000, no paid event) on the ordinary
  // list path and on the lifecycle-status-filtered path (their real status), beside a no-refund control.
  {
    name: "created-only pair: neither the partial nor the full record is pending (ordinary path)",
    query: (idOf) => ({
      paymentStatus: "pending",
      ids: [idOf("createdOnlyPartial"), idOf("createdOnlyFull"), idOf("openUnpaid")],
    }),
    expected: ["openUnpaid"],
  },
  {
    name: "created-only pair: neither is pending on the lifecycle-status-filtered path",
    query: (idOf) => ({
      paymentStatus: "pending",
      status: CREATED_ONLY_LIFECYCLE_STATUS,
      ids: [idOf("createdOnlyPartial"), idOf("createdOnlyFull"), idOf("openUnpaid")],
    }),
    expected: ["openUnpaid"],
  },
  {
    name: "created-only pair: the Unpaid tab excludes both and keeps the no-refund pending control",
    query: (idOf) => ({
      open: true,
      paymentStatus: "pending",
      archived: false,
      status: CREATED_ONLY_LIFECYCLE_STATUS,
      ids: [idOf("createdOnlyPartial"), idOf("createdOnlyFull"), idOf("openUnpaid")],
    }),
    expected: ["openUnpaid"],
  },
  {
    name: "pending at the pair's lifecycle status lists only no-record orders (no ids)",
    query: () => ({ paymentStatus: "pending", status: CREATED_ONLY_LIFECYCLE_STATUS }),
    expected: ["openUnpaid", "archivedUnpaid"],
  },
  {
    name: "created-only pair: only the partial record is in the partially_refunded filter (ordinary path)",
    query: (idOf) => ({
      paymentStatus: "partially_refunded",
      ids: [idOf("createdOnlyPartial"), idOf("createdOnlyFull"), idOf("openUnpaid")],
    }),
    expected: ["createdOnlyPartial"],
  },
  {
    name: "created-only pair: only the partial record is partially_refunded on the status-filtered path",
    query: (idOf) => ({
      paymentStatus: "partially_refunded",
      status: CREATED_ONLY_LIFECYCLE_STATUS,
      ids: [idOf("createdOnlyPartial"), idOf("createdOnlyFull"), idOf("openUnpaid")],
    }),
    expected: ["createdOnlyPartial"],
  },
  {
    name: "partially_refunded at the pair's lifecycle status lists the created-only partial alone (no ids)",
    query: () => ({
      paymentStatus: "partially_refunded",
      status: CREATED_ONLY_LIFECYCLE_STATUS,
    }),
    expected: ["createdOnlyPartial"],
  },
  {
    name: "ids narrows to the selection",
    query: (idOf) => ({ ids: [idOf("paid"), idOf("cancelled")] }),
    expected: ["paid", "cancelled"],
  },
  {
    name: "ids that name no order match nothing (and never break the query)",
    query: () => ({ ids: ["not-a-uuid", "00000000-0000-7000-8000-ffffffffffff"] }),
    expected: [],
  },
  {
    name: "createdFrom is inclusive and createdTo exclusive, on the first event's time",
    query: () => ({ createdFrom: dayAfterStart(2), createdTo: dayAfterStart(4) }),
    expected: ["paid", "paymentReceived"],
  },
  {
    name: "search matches the recipient's name",
    query: () => ({ search: "mona" }),
    expected: ["openUnpaid"],
  },
  {
    name: "search matches the phone typed with the national leading 0",
    query: () => ({ search: "010 1234 5678" }),
    expected: ["openUnpaid"],
  },
  {
    name: "search still matches the order number",
    query: () => ({ search: "1003" }),
    expected: ["paid"],
  },
  {
    name: "tags matches a tag case-insensitively (Part 2)",
    query: () => ({ tags: ["Vip"] }),
    expected: ["openUnpaid", "paid"],
  },
  {
    name: "several tags must all match (AND)",
    query: () => ({ tags: ["vip", "URGENT"] }),
    expected: ["openUnpaid"],
  },
  {
    name: "a tag no order carries matches nothing",
    query: () => ({ tags: ["nobody"] }),
    expected: [],
  },
  {
    name: "the tag filter combines with a tab's predicates",
    query: () => ({ tags: ["urgent"], open: true }),
    expected: ["openUnpaid"],
  },
];
