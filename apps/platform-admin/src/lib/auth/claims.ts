export function readTokenClaim(payload: Record<string, unknown>, name: string): unknown {
  const top = payload[name];
  if (top !== undefined) return top;
  const ext = payload["ext"];
  if (typeof ext !== "object" || ext === null || Array.isArray(ext)) return undefined;
  return (ext as Record<string, unknown>)[name];
}

export function readRolesClaim(payload: Record<string, unknown>): readonly string[] {
  const claim = readTokenClaim(payload, "roles");
  return Array.isArray(claim)
    ? claim.filter((role): role is string => typeof role === "string")
    : [];
}

export function readStringClaim(
  payload: Record<string, unknown>,
  name: string,
): string | undefined {
  const claim = readTokenClaim(payload, name);
  return typeof claim === "string" ? claim : undefined;
}

export type PlatformRole = "viewer" | "operator" | "admin";
const ROLE_RANK: Readonly<Record<PlatformRole, number>> = { viewer: 0, operator: 1, admin: 2 };

export function highestRole(roles: readonly string[]): PlatformRole | undefined {
  const known = roles.filter(
    (role): role is PlatformRole => role === "admin" || role === "operator" || role === "viewer",
  );
  if (known.length === 0) return undefined;
  return known.reduce((highest, role) => (ROLE_RANK[role] > ROLE_RANK[highest] ? role : highest));
}

export type PlatformClaimsVerdict =
  | {
      readonly ok: true;
      readonly principalId: string;
      readonly email: string | undefined;
      readonly roles: readonly string[];
    }
  | { readonly ok: false; readonly reason: "invalid" | "not_platform" | "forbidden_role" };

export function assessPlatformClaims(
  payload: Record<string, unknown>,
  platformTenantId: string,
): PlatformClaimsVerdict {
  const sub = payload["sub"];
  if (typeof sub !== "string" || sub.length === 0) return { ok: false, reason: "invalid" };
  const kind = readStringClaim(payload, "kind") ?? "customer";
  const tenantId = readStringClaim(payload, "tenant_id");
  if (kind !== "staff" || tenantId === undefined || tenantId !== platformTenantId) {
    return { ok: false, reason: "not_platform" };
  }
  const roles = readRolesClaim(payload);
  if (highestRole(roles) !== "admin") return { ok: false, reason: "forbidden_role" };
  return { ok: true, principalId: sub, email: readStringClaim(payload, "email"), roles };
}
