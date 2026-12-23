import { describe, expect, it } from "vitest";
import { ReturnSubmission, SUBMISSION_KEY_MAX_LENGTH } from "./return-submission";

const DIGEST = "0123456789abcdef".repeat(4);

describe("ReturnSubmission", () => {
  it("accepts a 1..200 character key and a lowercase-hex sha256 digest", () => {
    expect.hasAssertions();
    for (const key of ["k", "x".repeat(SUBMISSION_KEY_MAX_LENGTH)]) {
      const result = ReturnSubmission.create(key, DIGEST);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.key).toBe(key);
        expect(result.value.digest).toBe(DIGEST);
      }
    }
  });

  it("refuses an empty key, an over-long key and a digest that is not 64 lowercase hex characters", () => {
    expect.hasAssertions();
    expect(ReturnSubmission.create("", DIGEST).ok).toBe(false);
    const tooLong = ReturnSubmission.create("x".repeat(SUBMISSION_KEY_MAX_LENGTH + 1), DIGEST);
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok)
      expect(tooLong.error.fields).toEqual([
        { field: "submissionKey", message: expect.any(String) },
      ]);
    for (const digest of ["", "A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64)]) {
      const result = ReturnSubmission.create("key", digest);
      expect(result.ok, digest).toBe(false);
    }
  });
});
