import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
beforeEach(() => {
  expect.hasAssertions();
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", "platform");
  vi.stubEnv("RUNTIME_API_URL", "https://runtime.test");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function request(returnTo = "/") {
  const body = new URLSearchParams({
    email: "staff@example.test",
    password: "password",
    return_to: returnTo,
  });
  return new NextRequest("https://platform.example/auth/native-login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
}
it("sets a secure session from the staff endpoint only", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ accessToken: "jwt", expiresIn: 60 }));
  vi.stubGlobal("fetch", fetcher);
  const response = await POST(request());
  expect(response.status).toBe(303);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]?.[0]).toBe("https://runtime.test/api/v1/public/auth/staff/login");
  expect(fetcher.mock.calls.every(([url]) => !String(url).includes("merchant"))).toBe(true);
  expect(fetcher.mock.calls[0]?.[1].headers["x-tenant-id"]).toBe("platform");
  expect(response.cookies.get("morbeh_platform_session")).toMatchObject({
    value: "jwt",
    maxAge: 60,
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
  });
  expect(response.cookies.get("morbeh_platform_session")?.domain).toBeUndefined();
});
it.each([
  [401, "invalid"],
  [429, "limited"],
  [503, "unavailable"],
] as const)("maps %s to %s without merchant fallback", async (status, reason) => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status }));
  vi.stubGlobal("fetch", fetcher);
  const response = await POST(request());
  expect(response.headers.get("location")).toContain(`error=${reason}`);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls.every(([url]) => !String(url).includes("merchant"))).toBe(true);
});
it.each(["https://evil.example", "//evil.example"])("rejects unsafe return %s", async (target) => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ accessToken: "jwt", expiresIn: 60 })),
  );
  const response = await POST(request(target));
  expect(response.headers.get("location")).toBe("https://platform.example/");
});
it.each([
  [
    { error: { code: "MFA_REQUIRED" }, challenge: "signed", challengeExpiresIn: 60 },
    "/login/verify",
    "morbeh_platform_mfa_challenge",
  ],
  [
    {
      error: { code: "MFA_SETUP_REQUIRED" },
      setupChallenge: "signed",
      setupChallengeExpiresIn: 60,
    },
    "/login/setup",
    "morbeh_platform_mfa_setup",
  ],
] as const)("starts an mfa step", async (body, path, cookie) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body, { status: 403 })));
  const response = await POST(request());
  expect(response.headers.get("location")).toBe(`https://platform.example${path}`);
  expect(response.cookies.get(cookie)?.value).toBe("signed");
  expect(response.cookies.get("morbeh_platform_mfa_via")?.value).toBe("staff");
});
it("reports a network failure as unavailable", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  expect((await POST(request())).headers.get("location")).toContain("error=unavailable");
});

it("reports an mfa response without challenge", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: { code: "MFA_REQUIRED" } }, { status: 403 })),
  );
  expect((await POST(request())).headers.get("location")).toContain("error=mfa");
});
