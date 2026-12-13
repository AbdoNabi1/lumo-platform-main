/** The Plan 2B-1 lookup rule over one product's rows at one warehouse. Generic so plain row facts can use it too. */
export function resolveStockRow<T extends { readonly variantRef: string | null }>(
  rows: readonly T[],
  variantId: string | undefined,
): T | null {
  if (variantId !== undefined) {
    const exact = rows.find((row) => row.variantRef === variantId);
    if (exact !== undefined) return exact;
    const [only] = rows;
    return rows.length === 1 && only !== undefined && only.variantRef === null ? only : null;
  }
  const [only] = rows;
  return rows.length === 1 && only !== undefined ? only : null;
}
