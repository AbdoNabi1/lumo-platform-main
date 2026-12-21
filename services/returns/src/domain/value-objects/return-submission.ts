import { Guard, ValueObject } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { ValidationError } from "@platform/utils";

interface ReturnSubmissionProps {
  readonly key: string;
  readonly digest: string;
}

const DIGEST = /^[0-9a-f]{64}$/;
export const SUBMISSION_KEY_MAX_LENGTH = 200;

/**
 * The durable create-replay identity of a return request: the caller's `Idempotency-Key` (1..200 chars) and the
 * lowercase-hex sha256 of the canonical create input. Both are stored on the row (`submission_key`/`submission_digest`,
 * unique per tenant while the key is set) so a lost response can be retried without opening a second request.
 */
export class ReturnSubmission extends ValueObject<ReturnSubmissionProps> {
  static create(key: string, digest: string): Result<ReturnSubmission, ValidationError> {
    const guarded = Guard.againstEmpty(key, "submissionKey");
    if (!guarded.ok) return err(guarded.error);
    if (key.length > SUBMISSION_KEY_MAX_LENGTH) {
      return err(
        new ValidationError("Invalid submission key", [
          {
            field: "submissionKey",
            message: `must be at most ${SUBMISSION_KEY_MAX_LENGTH} characters`,
          },
        ]),
      );
    }
    if (!DIGEST.test(digest)) {
      return err(
        new ValidationError("Invalid submission digest", [
          { field: "submissionDigest", message: "must be a lowercase hex sha256" },
        ]),
      );
    }
    return ok(new ReturnSubmission({ key, digest }));
  }

  get key(): string {
    return this.props.key;
  }

  get digest(): string {
    return this.props.digest;
  }
}
