import type {
  QuantityFulfilment,
  QuantityItem,
  QuantityOrderLine,
} from "../domain/fulfillment-quantities";

/** Low-entropy fake id `00000000-0000-4000-8000-00000000000N` (CI's gitleaks flags random UUIDs). */
export function fixtureId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/** Order lines are 101.., products 201.., variants 301.., fulfilments 401.. so ids never collide. */
export const lineRef = (n: number): string => fixtureId(100 + n);
export const productRef = (n: number): string => fixtureId(200 + n);
export const variantRef = (n: number): string => fixtureId(300 + n);
export const fulfilmentId = (n: number): string => fixtureId(400 + n);

export function orderLine(
  n: number,
  product: number,
  quantity: number,
  variant: number | null = null,
): QuantityOrderLine {
  return {
    orderItemRef: lineRef(n),
    productRef: productRef(product),
    variantRef: variant === null ? null : variantRef(variant),
    quantity,
  };
}

/** A stored fulfilment item. `line` omitted = a ref-less legacy item. */
export function storedItem(
  product: number,
  quantity: number,
  line?: number,
  variant?: number,
): QuantityItem {
  return {
    productRef: productRef(product),
    quantity,
    ...(line === undefined ? {} : { orderItemRef: lineRef(line) }),
    ...(variant === undefined ? {} : { variantRef: variantRef(variant) }),
  };
}

export function storedFulfilment(
  n: number,
  status: string,
  items: readonly QuantityItem[],
  extra: Partial<Pick<QuantityFulfilment, "dispatchedAt" | "deliveredAt" | "trackingNumber">> = {},
): QuantityFulfilment {
  return { id: fulfilmentId(n), status, items, ...extra };
}

export const MARKER = new Date("2026-12-01T10:00:00.000Z");
