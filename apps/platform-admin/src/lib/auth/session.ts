import { cookies } from "next/headers";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { assessPlatformClaims } from "./claims";
import { SESSION_COOKIE, authSettings, jwksFetchHeaders, platformTenantId } from "./config";
export interface PlatformSession {
  readonly token: string;
  readonly principalId: string;
  readonly kind: "staff";
  readonly roles: readonly string[];
  readonly role: "admin";
  readonly email: string | undefined;
  readonly tenantId: string;
}
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
function getJwks() {
  jwks ??= createRemoteJWKSet(new URL(authSettings().jwksUrl), { headers: jwksFetchHeaders() });
  return jwks;
}
export async function readSession(): Promise<PlatformSession | null> {
  try {
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!token) return null;
    const settings = authSettings();
    const { payload } = await jwtVerify(token, getJwks(), {
      issuer: settings.issuerUrl,
      audience: settings.audience,
      algorithms: ["ES256"],
    });
    const tenantId = platformTenantId();
    const verdict = assessPlatformClaims(payload, tenantId);
    if (!verdict.ok) return null;
    return {
      token,
      principalId: verdict.principalId,
      kind: "staff",
      role: "admin",
      roles: verdict.roles,
      email: verdict.email,
      tenantId,
    };
  } catch {
    return null;
  }
}
