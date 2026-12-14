import type { OrderFulfilmentFactsDto, OrderFulfilmentLineDto } from "@/lib/api/orders";

/**
 * Wave 3b-1b-2 — the order lines a "fulfill everything that is left" request carries, taken from the SERVER'S
 * facts: every exact line with a positive `remainingToAllocate`, at exactly that number. It selects server
 * numbers; it never adds or subtracts anything itself, and never includes an unknown or anomalous line (the
 * server cannot say how much of it is free). Pure and client-safe.
 */
export function remainingLinesOf(
  facts: OrderFulfilmentFactsDto,
): readonly OrderFulfilmentLineDto[] {
  return facts.lines.filter(
    (line) =>
      line.state === "exact" && line.remainingToAllocate !== null && line.remainingToAllocate > 0,
  );
}

/** One requested line, as the create action parses it off the form. */
export interface RequestedLine {
  readonly productRef: string;
  readonly quantity: number;
  readonly orderItemRef?: string | undefined;
}

/** True when `requested` is exactly the remaining lines of `facts`, each at its remaining quantity. */
export function isWholeRemainingRequest(
  requested: readonly RequestedLine[],
  facts: OrderFulfilmentFactsDto,
): boolean {
  const remaining = remainingLinesOf(facts);
  if (requested.length !== remaining.length) return false;
  const byRef = new Map(remaining.map((line) => [line.orderItemRef, line.remainingToAllocate]));
  const seen = new Set<string>();
  for (const line of requested) {
    const ref = line.orderItemRef;
    if (ref === undefined || seen.has(ref) || byRef.get(ref) !== line.quantity) return false;
    seen.add(ref);
  }
  return true;
}

/** True when `requested` is exactly every ordered line at its full ordered quantity (the old API's only create). */
export function isWholeOrderRequest(
  requested: readonly RequestedLine[],
  items: readonly { readonly id: string; readonly quantity: number }[],
): boolean {
  if (requested.length !== items.length || items.length === 0) return false;
  const ordered = new Map(items.map((item) => [item.id, item.quantity]));
  const seen = new Set<string>();
  for (const line of requested) {
    const ref = line.orderItemRef;
    if (ref === undefined || seen.has(ref) || ordered.get(ref) !== line.quantity) return false;
    seen.add(ref);
  }
  return true;
}
