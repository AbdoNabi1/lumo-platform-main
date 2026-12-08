import { createRemoteJWKSet, jwtVerify } from "jose";
import { NextResponse, type NextRequest } from "next/server";
import { assessPlatformClaims } from "@/lib/auth/claims";
import {
  SESSION_COOKIE,
  authSettings,
  jwksFetchHeaders,
  platformTenantId,
} from "@/lib/auth/config";
import { clearSessionCookie } from "@/lib/auth/session-cookie";
import { publicOrigin } from "@/lib/public-origin";
const PUBLIC_PREFIXES = ["/login", "/auth/native-login", "/logout", "/api/healthz"];
const PUBLIC_EXACT = ["/favicon.ico", "/icon.svg"];
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
function getJwks() {
  jwks ??= createRemoteJWKSet(new URL(authSettings().jwksUrl), { headers: jwksFetchHeaders() });
  return jwks;
}
export async function middleware(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;
  if (
    PUBLIC_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)) ||
    PUBLIC_EXACT.includes(pathname) ||
    pathname.startsWith("/_next")
  )
    return NextResponse.next();
  const origin = publicOrigin(request);
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (token) {
    try {
      const settings = authSettings();
      const { payload } = await jwtVerify(token, getJwks(), {
        issuer: settings.issuerUrl,
        audience: settings.audience,
        algorithms: ["ES256"],
      });
      const verdict = assessPlatformClaims(payload, platformTenantId());
      if (verdict.ok) return NextResponse.next();
      if (verdict.reason === "not_platform")
        return clearSessionCookie(
          NextResponse.redirect(new URL("/login?error=not_platform", origin), 302),
        );
      if (verdict.reason === "forbidden_role")
        return pathname === "/forbidden" || pathname.startsWith("/forbidden/")
          ? NextResponse.next()
          : NextResponse.redirect(new URL("/forbidden", origin), 302);
    } catch {
      /* Invalid or unverifiable session. */
    }
  }
  const url = new URL("/login", origin);
  url.searchParams.set("return_to", `${pathname}${search}`);
  return clearSessionCookie(NextResponse.redirect(url, 302));
}
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
