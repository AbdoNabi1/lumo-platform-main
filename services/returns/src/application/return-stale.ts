import { ReturnRefusalError } from "../domain/errors";
import type { ReturnRequest } from "../domain/return-request";

/**
 * The caller acted on a version of the return that is no longer current: nothing is written, and the refusal names the
 * version and status the caller must refresh to. (A repeat of an operation that is ALREADY recorded is answered before
 * this check, so an ambiguous retry after the original committed still replays.)
 */
export function staleReturn(
  returnRequest: ReturnRequest,
  expectedVersion: number,
): ReturnRefusalError {
  return new ReturnRefusalError(
    "RETURN_STALE",
    `the return is at version ${returnRequest.version}, not ${expectedVersion}`,
    {
      details: {
        currentVersion: returnRequest.version,
        currentStatus: returnRequest.status.value,
      },
    },
  );
}
