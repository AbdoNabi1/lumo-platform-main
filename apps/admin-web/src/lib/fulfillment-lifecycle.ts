/**
 * T5.4 — UI-only copy of the backend's authoritative fulfillment-order lifecycle transition table
 * (`services/fulfillment/src/domain/value-objects/fulfillment-status.ts`'s `TRANSITIONS`).
 * `apps/*` may never import `services/*` (`docs/plans/README.md`'s global constraints), so this is
 * a hand-kept copy, not an import — if the backend's table ever changes, this one must be updated
 * to match by hand. Same technique as `lib/order-lifecycle.ts`/`lib/return-lifecycle.ts`.
 * Wave 3b-1b: `lib/fulfillment-lifecycle.parity.test.ts` now pins this table to the backend's source text
 * (a read-only file read, no service import), so it can no longer drift unnoticed.
 */
export const FULFILLMENT_LIFECYCLE_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  created: ["reservation_requested", "cancelled"],
  reservation_requested: ["confirmed", "failed"],
  confirmed: ["picking_started", "cancelled"],
  failed: ["reservation_requested", "cancelled"],
  picking_started: ["picking_completed"],
  picking_completed: ["packing_started"],
  packing_started: ["packing_completed"],
  // The manual "Mark as shipped" edge (wave 3b-1b D1) — offered only by the dialog, never by the dropdown.
  packing_completed: ["shipment_created", "shipment_dispatched"],
  // A voided label returns a carrier state to packing (spec 9a).
  shipment_created: ["tracking_assigned", "packing_completed"],
  tracking_assigned: ["shipment_dispatched", "packing_completed"],
  shipment_dispatched: ["in_transit"],
  in_transit: ["out_for_delivery", "delivery_failed", "returned"],
  out_for_delivery: ["delivered", "delivery_failed", "returned"],
  delivered: ["returned", "closed"],
  delivery_failed: ["in_transit", "returned", "closed"],
  returned: ["closed"],
  cancelled: ["closed"],
  closed: [],
};

/**
 * Unlike Returns (where every dedicated route's implied target set exactly equals its status's
 * full transition-table entry, so a status either has a dedicated action XOR the generic advance
 * fallback), Fulfillment's two status-scoped dedicated routes only cover *some* of their status's
 * targets:
 * - `reserve` ("Request a stock reservation via the InventoryPort") only ever moves the order
 *   toward `reservation_requested` — offered at `created` and `failed`, the two statuses whose
 *   transition table lists `reservation_requested` as a target (`failed` is the retry path after a
 *   failed reservation attempt).
 * - `mark-shipped` (wave 3b-1b: the merchant hands the parcel to a courier themself — no carrier is
 *   contacted and no label is created) moves the order straight to `shipment_dispatched` from any of
 *   the seven statuses BEFORE a carrier label exists (`MARK_SHIPPED_START_STATUSES`). It replaces the
 *   old "Request shipment" button, which asked a stub provider for a label and invented tracking
 *   data; no label-less `shipment_created` / `tracking_assigned` is offered manually any more.
 * `record_webhook` ("Record a carrier webhook (replay-safe)") is not scoped to one status at all —
 * it is how the carrier/inventory side of this domain reports back over time (reservation
 * confirmed/failed, tracking updates, delivery events), so it is offered whenever the fulfillment
 * order is not yet terminal, alongside whatever dedicated/advance controls that status also offers.
 */
const RESERVE_STATUSES: ReadonlySet<string> = new Set(["created", "failed"]);
/** The seven statuses a manual hand-off may start from (the backend's `MANUAL_DISPATCH_START_STATUSES`). */
const MARK_SHIPPED_START_STATUSES: ReadonlySet<string> = new Set([
  "created",
  "reservation_requested",
  "confirmed",
  "picking_started",
  "picking_completed",
  "packing_started",
  "packing_completed",
]);
const WEBHOOK_HIDDEN_STATUSES: ReadonlySet<string> = new Set(["closed"]);

/**
 * The transition targets each dedicated control is understood to cover at its status — used only to
 * compute the generic advance dropdown's residual options below, never to decide whether the
 * dedicated control itself renders (that's `canReserveFrom`/`canMarkShippedFrom`).
 *
 * `packing_completed`: the dialog covers `shipment_dispatched`; `shipment_created` belongs to a real
 * carrier label. `shipment_created` / `tracking_assigned`: the carrier attach owns the next step, so
 * the dropdown never offers `tracking_assigned` or `shipment_dispatched` there (the backend refuses
 * both through the generic route too). It does not offer `packing_completed` either, although the
 * table allows it: that edge is the voided-label return, driven by detaching/cancelling the real
 * carrier shipment; picking it by hand would send the fulfillment back to packing while a live
 * carrier shipment still exists (wave 3b-1b: a deliberate narrowing of contract C5 §5).
 */
const DEDICATED_COVERED_TARGETS: Readonly<Record<string, readonly string[]>> = {
  created: ["reservation_requested"],
  failed: ["reservation_requested"],
  packing_completed: ["shipment_created", "shipment_dispatched"],
  shipment_created: ["tracking_assigned", "packing_completed"],
  tracking_assigned: ["shipment_dispatched", "packing_completed"],
};

/** Whether `FulfillmentLifecycleActions` should render the "Request reservation" button at `status`. */
export function canReserveFrom(status: string): boolean {
  return RESERVE_STATUSES.has(status);
}

/** Whether `FulfillmentLifecycleActions` should render the "Mark as shipped" dialog at `status`. */
export function canMarkShippedFrom(status: string): boolean {
  return MARK_SHIPPED_START_STATUSES.has(status);
}

/** Whether `FulfillmentLifecycleActions` should render the "Record carrier webhook" form at `status`. */
export function canRecordFulfillmentWebhookFrom(status: string): boolean {
  return !WEBHOOK_HIDDEN_STATUSES.has(status);
}

/**
 * The statuses the generic "advance to…" dropdown may offer from `status` — the full transition
 * table entry, minus whatever targets a dedicated action at this status already covers (so the
 * dropdown never duplicates a control the operator already has). Returns an empty array for a
 * terminal status, an unrecognized one, or a status whose only targets are fully covered by a
 * dedicated control (e.g. `packing_completed`, covered by the dialog and the carrier) — the caller renders no
 * dropdown at all in that case, not a disabled one with nothing in it.
 */
export function advanceableFulfillmentStatusesFrom(status: string): readonly string[] {
  const all = FULFILLMENT_LIFECYCLE_TRANSITIONS[status] ?? [];
  const covered = DEDICATED_COVERED_TARGETS[status] ?? [];
  return all.filter((target) => !covered.includes(target));
}
