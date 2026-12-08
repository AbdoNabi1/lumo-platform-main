import { beforeEach, expect, it, vi } from "vitest";
import { exchangePassword } from "./native";
beforeEach(() => expect.hasAssertions());
it("sends credentials exclusively to staff login with the platform tenant", async () => {
  const fetchImpl = vi.fn().mockResolvedValue(Response.json({ accessToken: "jwt", expiresIn: 60 }));
  expect(
    await exchangePassword({
      runtimeUrl: "https://runtime.test",
      tenantId: "platform",
      email: "staff@example.test",
      password: "pw",
      fetchImpl,
    }),
  ).toEqual({ ok: true, token: "jwt", expiresIn: 60 });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(fetchImpl).toHaveBeenCalledWith(
    "https://runtime.test/api/v1/public/auth/staff/login",
    expect.objectContaining({
      headers: { "content-type": "application/json", "x-tenant-id": "platform" },
      method: "POST",
    }),
  );
});
it.each([
  [401, "invalid"],
  [429, "limited"],
  [503, "unavailable"],
] as const)("maps %s to %s", async (status, reason) => {
  const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status }));
  expect(
    await exchangePassword({
      runtimeUrl: "https://runtime.test",
      tenantId: "platform",
      email: "a",
      password: "b",
      fetchImpl,
    }),
  ).toEqual({ ok: false, reason });
});
it("recognizes an mfa challenge", async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValue(
      Response.json(
        { error: { code: "MFA_REQUIRED" }, challenge: "signed", challengeExpiresIn: 60 },
        { status: 403 },
      ),
    );
  expect(
    await exchangePassword({
      runtimeUrl: "https://runtime.test",
      tenantId: "platform",
      email: "a",
      password: "b",
      fetchImpl,
    }),
  ).toMatchObject({ ok: false, reason: "mfa", challenge: "signed" });
});
