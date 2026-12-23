import { describe, expect, it } from "vitest";
import { err } from "@platform/types";
import { RefundNotPaidError, RefundNotSettleableError, RefundUnconfirmedError } from "./index";
import { present } from "./interfaces/presenter";

/** Wave 3b-2a: the three refund refusals answer 409 with their own code; an unlisted code answers 422. */
describe("refund refusals over HTTP", () => {
  it.each([
    ["REFUND_REFUSED", new RefundNotPaidError()],
    ["REFUND_UNCONFIRMED", new RefundUnconfirmedError()],
    ["REFUND_NOT_SETTLEABLE", new RefundNotSettleableError("too early")],
  ])("%s is a 409", (code, error) => {
    const response = present(err(error), 200);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code, retryable: false, message: error.message });
  });
});
