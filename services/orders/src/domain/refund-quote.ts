/** One order line as the refund suggestion needs it. */
export interface QuoteLine {
  readonly orderItemId: string;
  readonly unitPriceMinor: number;
  readonly quantity: number;
  /** What discounts took off the whole line, as the order recorded it; absent when it did not. */
  readonly discountMinor?: number | undefined;
}

/** The order's own totals. The tax is stored only as a sum, never per line. */
export interface QuoteTotals {
  /** Product and order discounts together; the shipping discount is separate. */
  readonly discountMinor: number;
  readonly taxMinor: number;
  readonly taxIncluded: boolean;
  readonly shippingMinor: number;
  readonly shippingDiscountMinor: number;
}

/**
 * Splits `total` over `weights` in proportion, by largest remainder; ties go to the earlier one. BigInt
 * because a product of two amounts can pass 2^53. No weight at all shares nothing.
 */
export function shareByWeight(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((acc, weight) => acc + BigInt(weight), 0n);
  if (sum === 0n || total <= 0) return weights.map(() => 0);
  const exact = weights.map((weight) => BigInt(total) * BigInt(weight));
  const shares = exact.map((product) => product / sum);
  const left = Number(BigInt(total) - shares.reduce((acc, one) => acc + one, 0n));
  const byRemainder = exact
    .map((product, index) => ({ index, remainder: product % sum }))
    .sort((a, b) =>
      a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
    );
  for (const { index } of byRemainder.slice(0, left)) shares[index] = (shares[index] ?? 0n) + 1n;
  return shares.map(Number);
}

/**
 * The discount of each line, in the order given, or null when the record is missing or does not add up: every
 * line needs a whole number between nothing and its own price, and together they make the order's discount.
 */
export function recordedLineDiscounts(
  lines: readonly {
    readonly unitPriceMinor: number;
    readonly quantity: number;
    readonly discountMinor?: number | undefined;
  }[],
  discountMinor: number,
): readonly number[] | null {
  const recorded: number[] = [];
  for (const { unitPriceMinor, quantity, discountMinor: one } of lines) {
    if (one === undefined || !Number.isInteger(one) || one < 0 || one > unitPriceMinor * quantity) {
      return null;
    }
    recorded.push(one);
  }
  return recorded.reduce((acc, one) => acc + one, 0) === discountMinor ? recorded : null;
}

/**
 * The discount each line carries, by order line id: the recorded one, or (when the record is missing or does not
 * add up) its share of the order's discount by price. The answer does not depend on the order of the lines.
 */
export function baseLineDiscounts(
  lines: readonly QuoteLine[],
  discountMinor: number,
): ReadonlyMap<string, number> {
  const sorted = [...lines].sort((a, b) =>
    a.orderItemId < b.orderItemId ? -1 : a.orderItemId > b.orderItemId ? 1 : 0,
  );
  const gross = sorted.map((line) => line.unitPriceMinor * line.quantity);
  const subtotal = gross.reduce((acc, amount) => acc + amount, 0);
  const discounts =
    recordedLineDiscounts(sorted, discountMinor) ??
    shareByWeight(Math.min(discountMinor, subtotal), gross);
  return new Map(sorted.map((line, index) => [line.orderItemId, discounts[index] ?? 0]));
}

/**
 * What was paid for each line, by order line id: its price less its own discount (or, when that was not
 * recorded, its share of the order's), plus its share of a tax that was added on top. A SUGGESTION: a line
 * that was not taxed is not known here. The lines always add up to what the order charged for them, and
 * the answer does not depend on the order they are read in.
 */
export function netLineAmounts(
  lines: readonly QuoteLine[],
  totals: QuoteTotals,
): ReadonlyMap<string, number> {
  const sorted = [...lines].sort((a, b) =>
    a.orderItemId < b.orderItemId ? -1 : a.orderItemId > b.orderItemId ? 1 : 0,
  );
  const discounts = baseLineDiscounts(sorted, totals.discountMinor);
  const discounted = sorted.map(
    (line) => line.unitPriceMinor * line.quantity - (discounts.get(line.orderItemId) ?? 0),
  );
  const taxes = shareByWeight(totals.taxIncluded ? 0 : totals.taxMinor, discounted);
  return new Map(
    sorted.map((line, index) => [line.orderItemId, (discounted[index] ?? 0) + (taxes[index] ?? 0)]),
  );
}

/**
 * What `quantity` more units of a line come to, after `alreadyRefunded` of its `ordered` units. Rounded on
 * the running total, so refunding a line in parts gives back exactly the line.
 */
export function unitsAmount(
  netMinor: number,
  ordered: number,
  alreadyRefunded: number,
  quantity: number,
): number {
  if (
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    alreadyRefunded < 0 ||
    alreadyRefunded + quantity > ordered
  ) {
    throw new RangeError("quantity is not within what is left of the line");
  }
  const upTo = (units: number): number =>
    Number((BigInt(netMinor) * BigInt(units)) / BigInt(ordered));
  return upTo(alreadyRefunded + quantity) - upTo(alreadyRefunded);
}
