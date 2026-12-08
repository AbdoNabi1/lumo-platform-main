import { optionalEnv, requireProdEnv } from "@/lib/env";
export const SESSION_COOKIE = "morbeh_platform_session";
export const SESSION_COOKIE_ATTRIBUTES = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/",
} as const;
export function platformTenantId(): string {
  return requireProdEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local");
}
export function runtimeApiUrl(): string {
  return requireProdEnv("RUNTIME_API_URL", "http://localhost:3080");
}
export interface AuthSettings {
  readonly issuerUrl: string;
  readonly jwksUrl: string;
  readonly audience: string;
}
export function authSettings(): AuthSettings {
  return {
    issuerUrl: requireProdEnv("AUTH_ISSUER_URL", "http://localhost:4444/"),
    jwksUrl: requireProdEnv("AUTH_JWKS_URL", "http://localhost:4444/.well-known/jwks.json"),
    audience: optionalEnv("AUTH_AUDIENCE", "morbeh-admin"),
  };
}
export function jwksFetchHeaders(): Record<string, string> {
  return { "x-tenant-id": platformTenantId() };
}
