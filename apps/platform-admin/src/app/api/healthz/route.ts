import { NextResponse } from "next/server";

/**
 * Liveness/readiness probe target. Deliberately calls nothing: no cookie read and no runtime fetch,
 * so container health checks never depend on the runtime being reachable. Listed among the
 * middleware's public prefixes (Task 6) so it is never gated behind sign-in.
 */
export function GET(): NextResponse {
  return NextResponse.json({ status: "ok" });
}
