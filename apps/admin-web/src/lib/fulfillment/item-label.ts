import type { FulfillmentItemDto } from "@/lib/api/fulfillment";

/** The order line facts a fulfilment item is named from. */
export interface NamedOrderLine {
  readonly id: string;
  readonly productId: string;
  readonly name: string;
  readonly variantTitle: string | null;
}

export interface FulfilmentItemLabel {
  readonly quantity: number;
  /** The order line's name, or null when it cannot be named without guessing. */
  readonly name: string | null;
  readonly variantTitle: string | null;
  /** A stored item with no order-line ref (recorded before refs existed): named by its product, flagged as legacy. */
  readonly legacy: boolean;
}

/**
 * Names one fulfilment item from the ORDER'S lines. With an `orderItemRef` it is exactly that line (the
 * product must agree — a disagreeing ref is not named). A ref-less legacy item is named by its product ONLY
 * when every order line of that product has the same name, and is flagged `legacy`; the quantity is the one
 * stored on the fulfilment, never attributed to a particular line. Pure and client-safe.
 */
export function labelFulfilmentItem(
  item: FulfillmentItemDto,
  lines: readonly NamedOrderLine[],
): FulfilmentItemLabel {
  if (item.orderItemRef !== undefined) {
    const line = lines.find((candidate) => candidate.id === item.orderItemRef);
    return line !== undefined && line.productId === item.productRef
      ? { quantity: item.quantity, name: line.name, variantTitle: line.variantTitle, legacy: false }
      : { quantity: item.quantity, name: null, variantTitle: null, legacy: false };
  }
  const sameProduct = lines.filter((candidate) => candidate.productId === item.productRef);
  const names = new Set(sameProduct.map((candidate) => candidate.name));
  const only = sameProduct.length > 0 && names.size === 1 ? sameProduct[0] : undefined;
  return {
    quantity: item.quantity,
    name: only?.name ?? null,
    variantTitle: null,
    legacy: true,
  };
}
