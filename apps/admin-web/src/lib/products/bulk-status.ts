import type { ProductStatusValue } from "@/lib/api/products";

/**
 * Bulk status changes on the Products list: types, the hand-written input guard and the lifecycle matrix the
 * server action and the tests share. Client-safe (`import type` from `lib/api/*`; admin-web has no zod).
 */

/** What a merchant can set in bulk: Shopify's "Set as active", "Set as draft" and "Archive". */
export type BulkProductTarget = "active" | "draft" | "archived";

export const BULK_PRODUCT_TARGETS: readonly BulkProductTarget[] = ["active", "draft", "archived"];

/** The API caps a bulk run at 50 products (the same ceiling as the Orders selection). */
export const MAX_BULK_PRODUCTS = 50;

export interface BulkAttempt {
  readonly id: string;
  readonly from: ProductStatusValue;
  readonly transition: "publish" | "unpublish" | "archive";
  readonly key: string;
}

export interface BulkProductStatusInput {
  readonly target: BulkProductTarget;
  readonly ids: readonly string[];
  readonly attempts?: readonly BulkAttempt[];
}

export type BulkProductOutcome =
  | {
      readonly id: string;
      readonly outcome: "saved";
      readonly from: ProductStatusValue;
      readonly to: BulkProductTarget;
    }
  | { readonly id: string; readonly outcome: "noop" }
  /** Known to have changed nothing: an unsupported transition, a validation/permission/not-found refusal. */
  | {
      readonly id: string;
      readonly outcome: "refused";
      readonly message: string;
      /**
       * Set by the lifecycle call itself: the refusal came out of the execution (the product is gone, or a
       * rule rolled the change back), so an EARLIER attempt with the same key did not apply. A 401/403/422
       * is decided before the idempotency lookup and proves nothing about a request that committed.
       */
      readonly provesNoEffect?: boolean;
    }
  /** Network, 5xx or an in-flight key: may or may not have been applied. Still selected, safe to retry. */
  | { readonly id: string; readonly outcome: "unknown"; readonly message: string };

export type BulkPreparation =
  | {
      readonly status: "ok";
      readonly attempts: readonly BulkAttempt[];
      readonly results: readonly BulkProductOutcome[];
    }
  | { readonly status: "invalid" | "forbidden"; readonly message: string };

export type BulkProductResult =
  | { readonly status: "ok"; readonly results: readonly BulkProductOutcome[] }
  /** Bad target, nothing selected, a non-string id or more than 50 after de-duplication: no writes made. */
  | { readonly status: "invalid"; readonly message: string }
  /** The session cannot do this to products: no writes and no per-id "unchanged" reporting. */
  | { readonly status: "forbidden"; readonly message: string };

export type BulkTransition = "publish" | "unpublish" | "archive" | "noop" | "unsupported";

const MAX_ID_LENGTH = 200;

/**
 * The validated input. Ids are de-duplicated FIRST (a doubled id is one product), then capped, so 50 ids
 * picked twice are fine and 51 distinct ones are not. Every id must be a non-blank string.
 */
export function validateBulkInput(
  raw: unknown,
):
  | { readonly ok: true; readonly value: BulkProductStatusInput }
  | { readonly ok: false; readonly message: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "The request must be an object" };
  }
  const record = raw as Record<string, unknown>;
  const unknownKey = Object.keys(record).find(
    (key) => key !== "target" && key !== "ids" && key !== "attempts",
  );
  if (unknownKey !== undefined) return { ok: false, message: `Unknown field ${unknownKey}` };

  const target = BULK_PRODUCT_TARGETS.find((candidate) => candidate === record["target"]);
  if (target === undefined)
    return { ok: false, message: "target must be active, draft or archived" };

  const ids = record["ids"];
  if (!Array.isArray(ids) || ids.length === 0) {
    return { ok: false, message: "ids must be a non-empty array" };
  }
  const seen = new Set<string>();
  for (const id of ids as readonly unknown[]) {
    if (typeof id !== "string" || id.trim().length === 0 || id.length > MAX_ID_LENGTH) {
      return { ok: false, message: "every id must be a non-blank string" };
    }
    seen.add(id);
  }
  if (seen.size > MAX_BULK_PRODUCTS) {
    return { ok: false, message: `At most ${MAX_BULK_PRODUCTS} products per request` };
  }
  const attempts: BulkAttempt[] = [];
  if (record["attempts"] !== undefined) {
    if (!Array.isArray(record["attempts"])) return { ok: false, message: "invalid attempts" };
    const attempted = new Set<string>();
    for (const rawAttempt of record["attempts"] as unknown[]) {
      if (typeof rawAttempt !== "object" || rawAttempt === null || Array.isArray(rawAttempt))
        return { ok: false, message: "invalid attempt" };
      const item = rawAttempt as Record<string, unknown>;
      const from = typeof item["from"] === "string" ? asProductStatus(item["from"]) : undefined;
      const transition = from === undefined ? undefined : bulkTransition(from, target);
      if (
        Object.keys(item).some((key) => !["id", "from", "transition", "key"].includes(key)) ||
        typeof item["id"] !== "string" ||
        !seen.has(item["id"]) ||
        attempted.has(item["id"]) ||
        typeof item["key"] !== "string" ||
        item["key"].length === 0 ||
        item["key"].length > 200 ||
        from === undefined ||
        transition === "noop" ||
        transition === "unsupported" ||
        transition === undefined ||
        item["transition"] !== transition
      ) {
        return { ok: false, message: "invalid attempt" };
      }
      attempted.add(item["id"]);
      attempts.push({ id: item["id"], from, transition, key: item["key"] });
    }
  }
  return {
    ok: true,
    value: { target, ids: [...seen], ...(record["attempts"] === undefined ? {} : { attempts }) },
  };
}

/**
 * The 5 × 3 matrix. Archived is terminal here (there is no restore endpoint), a scheduled product can be
 * published now or archived but not "unscheduled" to draft, and the same status again is a no-op.
 *
 * | from \ to | active    | draft     | archived |
 * |-----------|-----------|-----------|----------|
 * | draft     | publish   | noop      | archive  |
 * | published | noop      | unpublish | archive  |
 * | unlisted  | publish   | unpublish | archive  |
 * | scheduled | publish   | unsupported | archive |
 * | archived  | unsupported | unsupported | noop   |
 */
export function bulkTransition(from: ProductStatusValue, to: BulkProductTarget): BulkTransition {
  switch (from) {
    case "draft":
      return to === "active" ? "publish" : to === "draft" ? "noop" : "archive";
    case "published":
      return to === "active" ? "noop" : to === "draft" ? "unpublish" : "archive";
    case "unlisted":
      return to === "active" ? "publish" : to === "draft" ? "unpublish" : "archive";
    case "scheduled":
      return to === "active" ? "publish" : to === "draft" ? "unsupported" : "archive";
    case "archived":
      return to === "archived" ? "noop" : "unsupported";
  }
}

/** Narrows a status string from the API to the five known values; anything else is `undefined`. */
export function asProductStatus(value: string): ProductStatusValue | undefined {
  switch (value) {
    case "draft":
    case "scheduled":
    case "published":
    case "unlisted":
    case "archived":
      return value;
    default:
      return undefined;
  }
}

export interface ProductBulkPermissions {
  /** `products:publish` on the API: Set as active and Set as draft. */
  readonly canPublish: boolean;
  /** `products:update` on the API: Archive. */
  readonly canArchive: boolean;
}

const NO_BULK_ACTIONS: ProductBulkPermissions = { canPublish: false, canArchive: false };

/** From the session role only; an unknown or missing role fails closed. The API stays the final authority. */
export function productBulkPermissionsFor(role: string | undefined): ProductBulkPermissions {
  return role === "admin" || role === "operator"
    ? { canPublish: true, canArchive: true }
    : NO_BULK_ACTIONS;
}

/** Whether the role may run this target (Set as active / draft need publish, Archive needs update). */
export function canRunBulkTarget(
  permissions: ProductBulkPermissions,
  target: BulkProductTarget,
): boolean {
  return target === "archived" ? permissions.canArchive : permissions.canPublish;
}
