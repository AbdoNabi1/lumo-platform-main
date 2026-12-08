// @vitest-environment node
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

const cookie = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => ({ value: cookie.token }) }),
}));

it("accepts the configured ES256 platform token and refuses wrong issuer, audience, algorithm, expiry and signature", async () => {
  expect.hasAssertions();
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const other = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "ES256", use: "sig" };
  const headers: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    headers.push(request.headers["x-tenant-id"] as string | undefined);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ keys: [jwk] }));
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing server address");
    const issuer = "https://issuer.example/";
    const audience = "platform-audience";
    const tenant = "00000000-0000-4000-8000-000000000001";
    vi.stubEnv("AUTH_ISSUER_URL", issuer);
    vi.stubEnv("AUTH_AUDIENCE", audience);
    vi.stubEnv("AUTH_JWKS_URL", `http://127.0.0.1:${address.port}/jwks`);
    vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", tenant);
    vi.stubEnv("APP_ENV", "production");
    vi.stubEnv("PLATFORM_ADMIN_ORIGIN", "https://platform.example");
    vi.resetModules();
    const { readSession } = await import("./session");
    const { middleware } = await import("../../middleware");
    const mint = (
      key: Parameters<SignJWT["sign"]>[0],
      alg: string,
      iss: string,
      aud: string,
      exp: string,
    ) =>
      new SignJWT({ kind: "staff", tenant_id: tenant, roles: ["admin"] })
        .setProtectedHeader({ alg, kid: "test-key" })
        .setSubject("staff-id")
        .setIssuer(iss)
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime(exp)
        .sign(key);
    const good = await mint(privateKey, "ES256", issuer, audience, "5m");
    cookie.token = good;
    expect(await readSession()).toMatchObject({
      token: good,
      principalId: "staff-id",
      tenantId: tenant,
      role: "admin",
      roles: ["admin"],
    });
    const request = (token: string) =>
      new NextRequest("https://platform.example/orders", {
        headers: { cookie: `morbeh_platform_session=${token}` },
      });
    const accepted = await middleware(request(good));
    expect(accepted.status).toBe(200);
    expect(accepted.cookies.get("morbeh_platform_session")).toBeUndefined();
    expect(headers.length).toBeGreaterThan(0);
    expect(headers.every((value) => value === tenant)).toBe(true);
    const bad = [
      await mint(privateKey, "ES256", "https://wrong.example/", audience, "5m"),
      await mint(privateKey, "ES256", issuer, "wrong-audience", "5m"),
      await mint(privateKey, "ES256", issuer, audience, "-1m"),
      await mint(randomBytes(32), "HS256", issuer, audience, "5m"),
      await mint(other.privateKey, "ES256", issuer, audience, "5m"),
    ];
    for (const token of bad) {
      cookie.token = token;
      expect(await readSession()).toBeNull();
      const response = await middleware(request(token));
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        "https://platform.example/login?return_to=%2Forders",
      );
      const cleared = response.cookies.get("morbeh_platform_session");
      expect(cleared).toMatchObject({
        value: "",
        maxAge: 0,
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      });
      expect(cleared?.domain).toBeUndefined();
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    cookie.token = "";
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  }
});
