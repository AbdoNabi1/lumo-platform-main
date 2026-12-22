import { err, ok, type Result } from "@platform/types";
import { ValidationError } from "@platform/utils";

/**
 * The use-case boundary invariant for every action that records WHO acted (mark-received, inspection, reject-items): a
 * nonblank STRING actor. Checked before the return is even loaded, so a missing or blank actor can neither write nor be
 * answered as a replay (a `/\S/.test(undefined)` coerces `undefined` to the text "undefined" and would pass).
 */
export function requireActorId(actorId: unknown): Result<string, ValidationError> {
  if (typeof actorId !== "string" || actorId.trim().length === 0) {
    return err(
      new ValidationError("Invalid return request", [
        { field: "actorId", message: "must not be blank" },
      ]),
    );
  }
  return ok(actorId);
}
