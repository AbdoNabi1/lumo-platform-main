import { NextResponse, type NextRequest } from "next/server";
import { exchangePassword } from "@/lib/auth/native";
import { platformTenantId, runtimeApiUrl } from "@/lib/auth/config";
import { setMfaCookies, setSetupCookies } from "@/lib/auth/mfa-cookies";
import { safeReturnTo } from "@/lib/auth/safe-return-to";
import { setSessionCookie } from "@/lib/auth/session-cookie";
import { publicOrigin } from "@/lib/public-origin";
function field(form: FormData, name: string, fallback: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : fallback;
}
export async function POST(request: NextRequest): Promise<NextResponse> {
  const origin = publicOrigin(request);
  const form = await request.formData();
  const returnTo = safeReturnTo(field(form, "return_to", "/"), origin);
  const result = await exchangePassword({
    runtimeUrl: runtimeApiUrl(),
    tenantId: platformTenantId(),
    email: field(form, "email", ""),
    password: field(form, "password", ""),
  });
  if (result.ok)
    return setSessionCookie(NextResponse.redirect(new URL(returnTo, origin), 303), result);
  if (result.reason === "mfa" && result.challenge !== undefined) {
    const next = new URL("/login/verify", origin);
    if (returnTo !== "/") next.searchParams.set("return_to", returnTo);
    const response = NextResponse.redirect(next, 303);
    response.headers.set("cache-control", "no-store");
    return setMfaCookies(response, {
      challenge: result.challenge,
      via: "staff",
      expiresIn: result.challengeExpiresIn ?? 300,
    });
  }
  if (result.reason === "mfa_setup") {
    const next = new URL("/login/setup", origin);
    if (returnTo !== "/") next.searchParams.set("return_to", returnTo);
    const response = NextResponse.redirect(next, 303);
    response.headers.set("cache-control", "no-store");
    return setSetupCookies(response, {
      setupChallenge: result.setupChallenge,
      via: "staff",
      expiresIn: result.setupChallengeExpiresIn ?? 600,
    });
  }
  const next = new URL("/login", origin);
  next.searchParams.set("error", result.reason);
  if (returnTo !== "/") next.searchParams.set("return_to", returnTo);
  return NextResponse.redirect(next, 303);
}
