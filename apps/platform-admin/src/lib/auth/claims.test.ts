import { beforeEach, describe, expect, it } from "vitest";
import {
  assessPlatformClaims,
  highestRole,
  readRolesClaim,
  readStringClaim,
  readTokenClaim,
} from "./claims";

beforeEach(() => expect.hasAssertions());

const tenant = "00000000-0000-4000-8000-000000000001";
const admin = { sub: "staff", kind: "staff", tenant_id: tenant, roles: ["admin"] };

describe("claim parsing", () => {
  it("prefers top-level claims and falls back to ext", () => {
    expect(readTokenClaim({ roles: ["admin"], ext: { roles: ["viewer"] } }, "roles")).toEqual([
      "admin",
    ]);
    expect(readStringClaim({ ext: { kind: "staff" } }, "kind")).toBe("staff");
    expect(readTokenClaim({ ext: [] }, "kind")).toBeUndefined();
    expect(readRolesClaim({ roles: ["admin", 1] })).toEqual(["admin"]);
    expect(readStringClaim({ kind: 1 }, "kind")).toBeUndefined();
  });
  it("reads roles from ext and handles absent or malformed roles", () => {
    expect(readRolesClaim({ ext: { roles: ["admin", "operator"] } })).toEqual([
      "admin",
      "operator",
    ]);
    expect(readRolesClaim({})).toEqual([]);
    expect(readRolesClaim({ roles: "admin" })).toEqual([]);
    expect(readRolesClaim({ roles: ["admin", 3, null, "viewer"] })).toEqual(["admin", "viewer"]);
    expect(readTokenClaim({ sub: "x" }, "roles")).toBeUndefined();
    expect(readTokenClaim({ roles: ["admin"] }, "roles")).toEqual(["admin"]);
    expect(readTokenClaim({ ext: { roles: ["admin"] } }, "roles")).toEqual(["admin"]);
    for (const ext of ["nonsense", null, ["a"], 7]) {
      expect(readTokenClaim({ ext }, "roles")).toBeUndefined();
    }
  });
  it("ignores unknown role strings", () => {
    expect(highestRole(["unknown", "viewer", "operator"])).toBe("operator");
    expect(highestRole(["platform-admin"])).toBeUndefined();
  });
});

describe("platform claims", () => {
  it("requires a subject", () => {
    expect(assessPlatformClaims({ ...admin, sub: "" }, tenant)).toEqual({
      ok: false,
      reason: "invalid",
    });
  });
  it.each([
    { ...admin, tenant_id: "00000000-0000-4000-8000-000000000002" },
    { ...admin, tenant_id: undefined },
    { ...admin, kind: "customer" },
  ])("rejects a different tenant or non-staff token", (payload) => {
    expect(assessPlatformClaims(payload, tenant)).toEqual({ ok: false, reason: "not_platform" });
  });
  it.each(["operator", "viewer", "platform-admin"])("forbids role %s", (role) => {
    expect(assessPlatformClaims({ ...admin, roles: [role] }, tenant)).toEqual({
      ok: false,
      reason: "forbidden_role",
    });
  });
  it("accepts platform staff with the admin role", () => {
    expect(assessPlatformClaims(admin, tenant)).toEqual({
      ok: true,
      principalId: "staff",
      email: undefined,
      roles: ["admin"],
    });
  });
});
