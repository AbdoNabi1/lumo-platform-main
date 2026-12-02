import { err, ok, type Result } from "@platform/types";
import { ValidationError } from "@platform/utils";
import type { HistoryCursor } from "../domain/inventory-adjustment-log";
import type { InventoryAdjustmentEntry } from "../domain/stock-adjustment";

export const HISTORY_CURSOR_MAX_LENGTH = 200;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** base64url(JSON.stringify({ c: createdAtISO, i: id })) — opaque to clients, ordered by `(created_at desc, id desc)`. */
export function encodeHistoryCursor(
  entry: Pick<InventoryAdjustmentEntry, "createdAt" | "id">,
): string {
  return Buffer.from(
    JSON.stringify({ c: entry.createdAt.toISOString(), i: entry.id }),
    "utf8",
  ).toString("base64url");
}

function invalid(): Result<HistoryCursor, ValidationError> {
  return err(
    new ValidationError("Invalid cursor", [{ field: "after", message: "is not a valid cursor" }]),
  );
}

/**
 * Strict decode: ≤ 200 chars, canonical base64url, a JSON object with EXACTLY the keys `c` and `i`, `c` an ISO-8601
 * instant that round-trips through `Date.toISOString()`, `i` a UUID. Anything else → `ValidationError` on field
 * `after` (422). A well-formed cursor whose row no longer exists is just a key boundary.
 */
export function decodeHistoryCursor(raw: string): Result<HistoryCursor, ValidationError> {
  if (raw.length === 0 || raw.length > HISTORY_CURSOR_MAX_LENGTH || !BASE64URL.test(raw)) {
    return invalid();
  }
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.toString("base64url") !== raw) return invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return invalid();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return invalid();
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 2 || keys[0] !== "c" || keys[1] !== "i") return invalid();
  const { c, i } = parsed as { c: unknown; i: unknown };
  if (typeof c !== "string" || typeof i !== "string" || !UUID_PATTERN.test(i)) return invalid();
  const date = new Date(c);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== c) return invalid();
  return ok({ createdAt: c, id: i });
}
