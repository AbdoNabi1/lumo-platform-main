import { canonicalRef } from "../domain/return-capacity";
import type { AcceptPreviewDto } from "./ports";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POOL_STATES = ["eligible", "exhausted", "absent", "review", "pending"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveSafe(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validCandidates(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const items = new Set<string>();
  for (const candidate of value as unknown[]) {
    if (
      !isRecord(candidate) ||
      typeof candidate["itemId"] !== "string" ||
      !UUID.test(candidate["itemId"]) ||
      typeof candidate["warehouseId"] !== "string" ||
      !UUID.test(candidate["warehouseId"]) ||
      (candidate["warehouseName"] !== null && typeof candidate["warehouseName"] !== "string") ||
      !isPositiveSafe(candidate["remaining"])
    )
      return false;
    const item = canonicalRef(candidate["itemId"]);
    if (items.has(item)) return false;
    items.add(item);
  }
  return true;
}

function validManualAdvisory(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value["state"] === "unavailable") return true;
  return (
    value["state"] === "known" &&
    typeof value["quantity"] === "number" &&
    Number.isSafeInteger(value["quantity"]) &&
    value["quantity"] >= 0 &&
    value["scope"] === "variant_since_first_shipment"
  );
}

/**
 * Whether a stock-port preview answer is safe to publish for the requested lines (in persisted order). A preview that
 * is structurally wrong must read as UNAVAILABLE, never as an empty or eligible set: an `eligible` pool needs at least
 * one valid candidate (distinct item, warehouse, nullable name, positive safe remaining), `pending` and the pending flag
 * must agree, and the manual advisory is either `unavailable` or a known nonnegative safe count with the exact scope.
 */
export function isValidAcceptPreview(
  preview: unknown,
  lines: readonly { readonly orderItemRef: string; readonly quantity: number }[],
): preview is AcceptPreviewDto {
  if (!isRecord(preview) || !Array.isArray(preview["lines"])) return false;
  const previewed = preview["lines"] as unknown[];
  if (previewed.length !== lines.length) return false;
  return lines.every((line, i) => {
    const entry = previewed[i];
    if (!isRecord(entry)) return false;
    const state = entry["poolState"];
    return (
      typeof entry["orderItemRef"] === "string" &&
      canonicalRef(entry["orderItemRef"]) === line.orderItemRef &&
      entry["requestedQuantity"] === line.quantity &&
      typeof state === "string" &&
      POOL_STATES.includes(state) &&
      validCandidates(entry["candidates"]) &&
      (state !== "eligible" || (entry["candidates"] as unknown[]).length > 0) &&
      typeof entry["shipmentPending"] === "boolean" &&
      entry["shipmentPending"] === (state === "pending") &&
      validManualAdvisory(entry["manualReturnRestock"])
    );
  });
}
