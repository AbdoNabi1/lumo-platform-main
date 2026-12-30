import { createHash } from "node:crypto";
import type { MutationResult } from "@/lib/api/client";
import { newIdempotencyKey } from "@/lib/api/mutation";
import { handleFromTitle, randomToken } from "@/lib/products/handles";

/** New draws after the first handle turned out to be taken. */
const MAX_REDRAWS = 3;
/** Room for `-` and the token inside a menu's 60 characters, the shortest limit of the four. */
const BASE_MAX = 50;
const ATTEMPT = /^[a-z0-9]{16}$/;

export interface NewHandleInput {
  readonly kind: "brand" | "category" | "collection" | "menu";
  /** What the merchant typed in the handle box, trimmed. Never changed when it is not empty. */
  readonly typed: string;
  readonly name: string;
  /** The form's attempt id (`useHandleAttempt`): the same until the record was created. */
  readonly attempt: unknown;
  /** Whatever else the record is created with. */
  readonly rest?: unknown;
  /** Handles that mean something else and are never given to a new record. */
  readonly reserved?: readonly string[];
  /** Which refusal means "taken", where the API has other conflicts too. */
  readonly isTaken?: (message: string) => boolean;
}

/** The digest's first 32 hex digits, written as the UUID an Idempotency-Key usually is. */
const asKey = (hex: string) =>
  [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join(
    "-",
  );

/**
 * Creates a record whose handle the merchant may leave empty: the Latin part of its name, or
 * `<kind>-<6 characters>` for an Arabic one, and with 6 characters added while it is taken.
 *
 * Without a typed handle nothing would stop the same form, sent again after a lost answer, from
 * creating a second record. So the handle AND the Idempotency-Key come from the attempt and the
 * content: the same form gives the same key, and the API replays its first answer.
 */
export async function createWithHandle<T>(
  { kind, typed, name, attempt, rest, reserved = [], isTaken = () => true }: NewHandleInput,
  create: (handle: string, idempotencyKey: string) => Promise<MutationResult<T>>,
): Promise<MutationResult<T>> {
  if (typed !== "") return create(typed, newIdempotencyKey());

  const id = typeof attempt === "string" && ATTEMPT.test(attempt) ? attempt : randomToken(16);
  const base = handleFromTitle(name).slice(0, BASE_MAX).replace(/-+$/, "");
  for (let draw = 0; ; draw += 1) {
    const digest = createHash("sha256")
      .update(JSON.stringify([kind, id, name, rest ?? null, draw]))
      .digest("hex");
    const plain = draw === 0 && base !== "" && !reserved.includes(base);
    const handle = plain ? base : `${base === "" ? kind : base}-${digest.slice(-6)}`;
    const result = await create(handle, asKey(digest));
    // `retryable`: the first send of this very key is still running. Another handle would be a second record.
    const taken =
      result.outcome === "conflict" && result.retryable !== true && isTaken(result.message);
    if (!taken || draw === MAX_REDRAWS) return result;
  }
}
