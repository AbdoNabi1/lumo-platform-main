import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
beforeEach(() => expect.hasAssertions());
it("redirects when challenge is absent", async () => {
  const request = new NextRequest("https://platform.example/auth/native-login/verify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "code=123456",
  });
  const response = await POST(request);
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("https://platform.example/login");
});
it("verifies a staff challenge and sets the session", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ accessToken: "jwt", expiresIn: 60 }));
  vi.stubGlobal("fetch", fetcher);
  const request = new NextRequest("https://platform.example/auth/native-login/verify", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "morbeh_platform_mfa_challenge=signed; morbeh_platform_mfa_via=staff",
    },
    body: "code=123456",
  });
  const response = await POST(request);
  expect(fetcher.mock.calls[0]?.[0]).toContain("/staff/login/verify");
  expect(response.cookies.get("morbeh_platform_session")?.value).toBe("jwt");
  vi.unstubAllGlobals();
});
