/**
 * Opening quantities the create action could not write (wave 3a-1). Creating a product redirects to
 * it, so what the merchant typed and what was refused travels in the address of the page it lands
 * on: `?saved=partial&stock=<location>:<quantity>,...`. Client-safe: no server imports, so the
 * action that writes the address and the page that reads it share one definition.
 */

export interface OpeningStockLine {
  /** The location the quantity was meant for; `null` while the shop has none yet. */
  readonly locationId: string | null;
  /** The whole number that was typed. */
  readonly quantity: number;
}

const MAX_LINES = 50;

/** The value of the `stock` parameter (not yet percent-encoded for an address). */
export function encodeOpeningStock(lines: readonly OpeningStockLine[]): string {
  return lines
    .map((line) => `${encodeURIComponent(line.locationId ?? "")}:${line.quantity}`)
    .join(",");
}

/**
 * Reads the `stock` parameter back. Anything malformed is dropped, never guessed: a quantity is an
 * unsigned whole number, a location is used once, and the list is capped.
 */
export function decodeOpeningStock(raw: string | undefined): readonly OpeningStockLine[] {
  if (raw === undefined || raw.length === 0) return [];
  const lines: OpeningStockLine[] = [];
  const seen = new Set<string | null>();
  for (const part of raw.split(",").slice(0, MAX_LINES)) {
    const colon = part.lastIndexOf(":");
    if (colon < 0) continue;
    const quantityText = part.slice(colon + 1);
    if (!/^\d{1,15}$/.test(quantityText)) continue;
    const quantity = Number(quantityText);
    if (!Number.isSafeInteger(quantity)) continue;
    let locationId: string | null;
    try {
      const decoded = decodeURIComponent(part.slice(0, colon));
      locationId = decoded === "" ? null : decoded;
    } catch {
      continue;
    }
    if (seen.has(locationId)) continue;
    seen.add(locationId);
    lines.push({ locationId, quantity });
  }
  return lines;
}
