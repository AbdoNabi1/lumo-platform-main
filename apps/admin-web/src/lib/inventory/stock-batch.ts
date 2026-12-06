/**
 * The Inventory page's batch save: types, the hand-written input guard and the one classification of a
 * stock write that the server action and the draft state share. Client-safe: values only here, and
 * `import type` from `lib/api/*` (admin-web has no zod, so validation is by hand).
 */
import type { MutationResult } from "@/lib/api/client";
import type { AdjustStockInput, ReceiveStockInput } from "@/lib/api/inventory";
import {
  isStockAdjustmentReason,
  STOCK_NOTE_MAX_LENGTH,
  STOCK_QUANTITY_MAX,
  type StockAdjustmentReason,
} from "./stock-adjustment-reasons";

export type StockDraftMode = "available" | "onHand" | "delta";

/**
 * `never`: no attempt has reached the server. `inFlight`: sent, no answer yet. `unknown`: it may or may not
 * have been applied. `refused`: known to have had no stock effect.
 */
export type StockAttemptState = "never" | "notAttempted" | "inFlight" | "unknown" | "refused";

/** `${productId}:${variantId}:${warehouseId}` — ONE draft per key across both columns. */
export type StockDraftKey = `${string}:${string}:${string}`;

/**
 * What an attempted entry sends, frozen together with its opKey: a retry resends this exact endpoint, body
 * and key even after a refresh or a location change. The Inventory page itself only uses "adjust".
 */
export type FrozenStockRequest =
  | { readonly endpoint: "adjust"; readonly body: AdjustStockInput }
  | { readonly endpoint: "receive"; readonly body: ReceiveStockInput };

export interface StockBatchEntry {
  readonly opKey: string;
  readonly request: FrozenStockRequest;
}

export const MAX_STOCK_BATCH = 100;

export interface SaveStockBatchInput {
  readonly entries: readonly StockBatchEntry[];
}

export type StockEntryOutcome =
  | { readonly opKey: string; readonly outcome: "saved"; readonly available: number | null }
  /**
   * Known to have NO stock effect, localized. `rolledBack` is true only when the refusal came from the stock
   * execution itself (the target is gone, or the change was refused and rolled back); a refusal from the
   * transport (signed out, not allowed, request rejected before the stock code ran) proves nothing about an
   * EARLIER attempt with the same key.
   */
  | {
      readonly opKey: string;
      readonly outcome: "refused";
      readonly message: string;
      readonly rolledBack: boolean;
    }
  /** May or may not have been applied: stays frozen, retry with the SAME key and body. */
  | { readonly opKey: string; readonly outcome: "unknown"; readonly message: string };

export type SaveStockBatchResult =
  | { readonly status: "ok"; readonly results: readonly StockEntryOutcome[] }
  /** Runtime validation failed: NO API call was made. */
  | { readonly status: "invalid"; readonly message: string }
  /** The session's role cannot adjust (or there is no session): NO API call was made. */
  | { readonly status: "forbidden"; readonly message: string };

type Validated =
  | { readonly ok: true; readonly value: SaveStockBatchInput }
  | { readonly ok: false; readonly message: string };

const fail = (message: string): Validated => ({ ok: false, message });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isAbsoluteQuantity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= STOCK_QUANTITY_MAX
  );
}

function isDeltaQuantity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    Math.abs(value) <= STOCK_QUANTITY_MAX
  );
}

function metaProblem(body: Record<string, unknown>): string | null {
  if (body["reason"] !== undefined && !isStockAdjustmentReason(body["reason"])) {
    return "reason is not one of the allowed reasons";
  }
  if (body["note"] !== undefined) {
    if (typeof body["note"] !== "string") return "note must be text";
    if (body["note"].length > STOCK_NOTE_MAX_LENGTH) {
      return `note is longer than ${STOCK_NOTE_MAX_LENGTH} characters`;
    }
  }
  return null;
}

const TARGET_KEYS = ["productId", "variantId", "warehouseId"] as const;
const META_KEYS = ["reason", "note"] as const;
const ADJUST_KEYS = [...TARGET_KEYS, "onHand", "available", "delta", ...META_KEYS] as const;
const RECEIVE_KEYS = [...TARGET_KEYS, "quantity", ...META_KEYS] as const;

/** One entry's problem (null = fine). The body is checked as it will be sent: nothing is stripped or repaired. */
function entryProblem(
  entry: unknown,
): { readonly problem: string } | { readonly target: string; readonly opKey: string } {
  if (!isRecord(entry)) return { problem: "every entry must be an object" };
  if (!hasOnlyKeys(entry, ["opKey", "request"])) return { problem: "an entry has unknown fields" };
  const { opKey, request } = entry;
  if (!isNonEmptyString(opKey)) return { problem: "every entry needs an opKey" };
  if (!isRecord(request)) return { problem: "every entry needs a request" };
  if (!hasOnlyKeys(request, ["endpoint", "body"]))
    return { problem: "a request has unknown fields" };
  const { endpoint, body } = request;
  if (endpoint !== "adjust" && endpoint !== "receive") return { problem: "unknown endpoint" };
  if (!isRecord(body)) return { problem: "every request needs a body" };
  if (!hasOnlyKeys(body, endpoint === "adjust" ? ADJUST_KEYS : RECEIVE_KEYS)) {
    return { problem: "a body has unknown fields" };
  }
  for (const key of TARGET_KEYS) {
    if (!isNonEmptyString(body[key])) return { problem: `${key} is required` };
  }

  if (endpoint === "adjust") {
    const present = (["onHand", "available", "delta"] as const).filter(
      (key) => body[key] !== undefined,
    );
    if (present.length !== 1) return { problem: "send exactly one of onHand, available or delta" };
    const field = present[0] as "onHand" | "available" | "delta";
    const ok = field === "delta" ? isDeltaQuantity(body[field]) : isAbsoluteQuantity(body[field]);
    if (!ok) return { problem: `${field} is not a valid whole quantity` };
  } else {
    const quantity = body["quantity"];
    if (!isAbsoluteQuantity(quantity) || quantity < 1) {
      return { problem: "quantity must be a positive whole number" };
    }
  }
  const meta = metaProblem(body);
  if (meta !== null) return { problem: meta };
  return {
    opKey,
    target: `${String(body["productId"])}:${String(body["variantId"])}:${String(body["warehouseId"])}`,
  };
}

/**
 * The hand-written boundary of `saveStockBatchAction` (C8): an object with an `entries` array of 1..100
 * entries, each `{ opKey, request: { endpoint: "adjust" | "receive", body } }`, with distinct opKeys and
 * distinct (product, variant, location) targets. Unknown fields anywhere — `tenantId`, `actorId`,
 * `productHasSingleVariant`, `mode` — are refused, never stripped. A refused guard means no API call.
 */
export function validateStockBatch(raw: unknown): Validated {
  if (!isRecord(raw)) return fail("The changes could not be read.");
  if (!hasOnlyKeys(raw, ["entries"])) return fail("The changes have unknown fields.");
  const entries = raw["entries"];
  if (!Array.isArray(entries)) return fail("The changes could not be read.");
  if (entries.length === 0) return fail("There is nothing to save.");
  if (entries.length > MAX_STOCK_BATCH) {
    return fail(`Save at most ${MAX_STOCK_BATCH} changes at a time.`);
  }
  const opKeys = new Set<string>();
  const targets = new Set<string>();
  for (const entry of entries as readonly unknown[]) {
    const checked = entryProblem(entry);
    if ("problem" in checked) return fail(checked.problem);
    if (opKeys.has(checked.opKey)) return fail("Two changes share one operation key.");
    if (targets.has(checked.target)) return fail("Two changes target the same stock.");
    opKeys.add(checked.opKey);
    targets.add(checked.target);
  }
  return { ok: true, value: raw as unknown as SaveStockBatchInput };
}

/**
 * The single classification of a stock write (R12). `ok` → saved. 422, 403, 404, 401 → refused: the request
 * was not applied. 409 `BUSINESS_RULE` (below Committed) and `CONCURRENCY` → refused: the transaction rolled
 * back (a cached CONCURRENCY reply would replay for the same key, so the user re-initiates with a NEW key).
 * 409 `CONFLICT` or no code → unknown: that is the in-flight Idempotency-Key reply (the stock routes never
 * emit the domain ConflictError). Network, timeout, 5xx and a malformed 2xx body → unknown. The message text
 * never decides.
 */
export function classifyStockWrite(
  result: MutationResult<unknown>,
): "saved" | "refused" | "unknown" {
  switch (result.outcome) {
    case "ok":
      return "saved";
    case "invalid":
    case "forbidden":
    case "not_found":
    case "unauthorized":
      return "refused";
    case "conflict":
      return result.code === "BUSINESS_RULE" || result.code === "CONCURRENCY"
        ? "refused"
        : "unknown";
    case "error":
      return "unknown";
  }
}

/**
 * Whether a refusal proves an EARLIER attempt with the same key had no stock effect: only a result of the
 * stock execution itself does (the target is gone — 404; or the change was refused and rolled back — 409
 * `BUSINESS_RULE` / `CONCURRENCY`). A signed-out, not-allowed or request-rejected reply (401, 403, 422) may
 * have been decided before the idempotency lookup, so it proves nothing about a request that committed.
 */
export function provesNoStockEffect(result: MutationResult<unknown>): boolean {
  if (result.outcome === "not_found") return true;
  return (
    result.outcome === "conflict" &&
    (result.code === "BUSINESS_RULE" || result.code === "CONCURRENCY")
  );
}

/** The quantity field a frozen adjust request posts, for display and for the preview. */
export function frozenMode(request: FrozenStockRequest): StockDraftMode | "receive" {
  if (request.endpoint === "receive") return "receive";
  if (request.body.available !== undefined) return "available";
  if (request.body.onHand !== undefined) return "onHand";
  return "delta";
}

export type { StockAdjustmentReason };
