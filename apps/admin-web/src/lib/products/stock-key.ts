import { createHash } from "node:crypto";

/** What an absolute first/next stock write sets, once every default has been resolved. */
export interface ResolvedStockBody {
  readonly productId: string;
  readonly variantId: string;
  readonly warehouseId: string;
  readonly available: number;
}

/** The longest attempt key the editor sends; the bound key adds a 25-character digest to it. */
export const MAX_STOCK_KEY_LENGTH = 64;

/**
 * The Idempotency-Key a stock write goes out with. The API replays a key per tenant, whatever the body, so a
 * key reused for another warehouse, variant or quantity would answer with the OLD write's success. Binding
 * the merchant's attempt key to the fully resolved body makes that impossible by construction: the same
 * attempt against the same resolved target keeps the same key (a lost reply replays), and any other target
 * — a default location that moved, a different variant — is a new body and so a new key.
 */
export function boundStockKey(attemptKey: string, body: ResolvedStockBody): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([body.productId, body.variantId, body.warehouseId, body.available]))
    .digest("hex")
    .slice(0, 24);
  return `${attemptKey}-${digest}`;
}
