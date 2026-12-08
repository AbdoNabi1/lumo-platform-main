import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  verify: vi.fn(),
  jwks: vi.fn(() => "keyset"),
}));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("jose", () => ({ createRemoteJWKSet: mocks.jwks, jwtVerify: mocks.verify }));
import { readSession } from "./session";
beforeEach(() => {
  expect.hasAssertions();
  vi.clearAllMocks();
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local");
  vi.stubEnv("AUTH_ISSUER_URL", "https://issuer.example/");
  vi.stubEnv("AUTH_AUDIENCE", "platform-audience");
  mocks.cookies.mockResolvedValue({ get: () => ({ value: "jwt" }) });
});
it("returns null for absent cookies", async () => {
  mocks.cookies.mockResolvedValue({ get: () => undefined });
  expect(await readSession()).toBeNull();
});
it("returns null when request cookies throw", async () => {
  mocks.cookies.mockRejectedValue(new Error("scope"));
  expect(await readSession()).toBeNull();
});
it("returns null for invalid signature", async () => {
  mocks.verify.mockRejectedValue(new Error("invalid"));
  expect(await readSession()).toBeNull();
});
it.each([
  { kind: "customer", tenant_id: "tenant-local", roles: ["admin"] },
  { kind: "staff", tenant_id: "other", roles: ["admin"] },
  { kind: "staff", tenant_id: "tenant-local", roles: ["viewer"] },
  { kind: "staff", tenant_id: "tenant-local", roles: ["operator"] },
])("rejects unsuitable verified claims", async (payload) => {
  mocks.verify.mockResolvedValue({ payload: { ...payload, sub: "id" } });
  expect(await readSession()).toBeNull();
});
it("verifies ES256 and returns platform admin identity", async () => {
  mocks.verify.mockResolvedValue({
    payload: {
      sub: "id",
      kind: "staff",
      tenant_id: "tenant-local",
      roles: ["admin"],
      email: "a@example.test",
    },
  });
  expect(await readSession()).toMatchObject({
    token: "jwt",
    tenantId: "tenant-local",
    principalId: "id",
    role: "admin",
  });
  expect(mocks.verify).toHaveBeenCalledWith(
    "jwt",
    expect.anything(),
    expect.objectContaining({
      algorithms: ["ES256"],
      issuer: "https://issuer.example/",
      audience: "platform-audience",
    }),
  );
});
