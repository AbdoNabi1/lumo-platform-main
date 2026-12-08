import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ verify: vi.fn(), jwks: vi.fn(() => "keyset") }));
vi.mock("jose", () => ({ createRemoteJWKSet: mocks.jwks, jwtVerify: mocks.verify }));
import { config, middleware } from "./middleware";
const admin = { sub: "id", kind: "staff", tenant_id: "tenant-local", roles: ["admin"] };
beforeEach(() => {
  expect.hasAssertions();
  vi.clearAllMocks();
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local");
  vi.stubEnv("AUTH_ISSUER_URL", "https://issuer.example/");
  vi.stubEnv("AUTH_AUDIENCE", "platform-audience");
  mocks.verify.mockResolvedValue({ payload: admin });
});
function request(path: string, token?: string) {
  return new NextRequest(`https://platform.example${path}`, {
    headers: token === undefined ? {} : { cookie: `morbeh_platform_session=${token}` },
  });
}
it.each([
  "/login",
  "/login/verify",
  "/login/setup",
  "/auth/native-login",
  "/auth/native-login/verify",
  "/logout",
  "/api/healthz",
  "/icon.svg",
])("lets %s through without verifying", async (path) => {
  const response = await middleware(request(path));
  expect(response.status).toBe(200);
  expect(mocks.verify).not.toHaveBeenCalled();
});
it.each(["/signup", "/forgot-password", "/consent", "/accept-invite"])("gates %s", async (path) => {
  const response = await middleware(request(path));
  expect(response.status).toBe(302);
  expect(new URL(response.headers.get("location")!).pathname).toBe("/login");
});
it("redirects unsigned users and clears the cookie", async () => {
  const response = await middleware(request("/orders"));
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toContain("return_to=%2Forders");
  expect(response.cookies.get("morbeh_platform_session")).toMatchObject({
    maxAge: 0,
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
  });
  expect(response.cookies.get("morbeh_platform_session")?.domain).toBeUndefined();
});
it("clears expired tokens", async () => {
  mocks.verify.mockRejectedValue(new Error("expired"));
  const response = await middleware(request("/orders", "jwt"));
  expect(response.headers.get("location")).toContain("return_to=%2Forders");
  expect(response.cookies.get("morbeh_platform_session")?.maxAge).toBe(0);
});
it.each([
  { ...admin, tenant_id: "other" },
  { ...admin, kind: "customer" },
  { ...admin, tenant_id: undefined },
])("rejects a nonplatform token", async (payload) => {
  mocks.verify.mockResolvedValue({ payload });
  const response = await middleware(request("/orders", "jwt"));
  expect(response.headers.get("location")).toContain("error=not_platform");
  expect(response.cookies.get("morbeh_platform_session")?.maxAge).toBe(0);
});
it("rejects a tenant differing by one character", async () => {
  const expected = "aaaaaaaa-0000-4000-8000-000000000001";
  const other = "baaaaaaa-0000-4000-8000-000000000001";
  expect(expected).not.toBe(other);
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", expected);
  mocks.verify.mockResolvedValue({ payload: { ...admin, tenant_id: other } });
  const response = await middleware(request("/", "jwt"));
  expect(response.headers.get("location")).toContain("error=not_platform");
});
it.each(["viewer", "operator"])(
  "forbids platform %s without clearing their cookie",
  async (role) => {
    mocks.verify.mockResolvedValue({ payload: { ...admin, roles: [role] } });
    const response = await middleware(request("/orders", "jwt"));
    expect(response.headers.get("location")).toBe("https://platform.example/forbidden");
    expect(response.cookies.get("morbeh_platform_session")).toBeUndefined();
    expect((await middleware(request("/forbidden", "jwt"))).status).toBe(200);
  },
);
it("gates forbidden by tenant", async () => {
  mocks.verify.mockResolvedValue({ payload: { ...admin, tenant_id: "other" } });
  expect((await middleware(request("/forbidden", "jwt"))).headers.get("location")).toContain(
    "error=not_platform",
  );
});
it("lets an admin visit forbidden without clearing the cookie", async () => {
  const response = await middleware(request("/forbidden", "jwt"));
  expect(response.status).toBe(200);
  expect(response.cookies.get("morbeh_platform_session")).toBeUndefined();
});

it("accepts admin and pins ES256", async () => {
  expect((await middleware(request("/orders", "jwt"))).status).toBe(200);
  expect(mocks.verify).toHaveBeenCalledWith(
    "jwt",
    expect.anything(),
    expect.objectContaining({
      algorithms: ["ES256"],
      issuer: "https://issuer.example/",
      audience: "platform-audience",
    }),
  );
  expect(config.matcher).toEqual(["/((?!_next/static|_next/image|favicon.ico).*)"]);
});
