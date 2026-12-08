import { beforeEach, expect, it, vi } from "vitest";
import { verifyLoginCode } from "./mfa-verify";
beforeEach(() => expect.hasAssertions());
it("uses the staff verification endpoint", async () => {
  const fetchImpl = vi.fn().mockResolvedValue(Response.json({ accessToken: "jwt", expiresIn: 60 }));
  expect(
    await verifyLoginCode({
      runtimeUrl: "https://runtime.test",
      tenantId: "t",
      via: "staff",
      challenge: "signed",
      code: "123456",
      fetchImpl,
    }),
  ).toEqual({ ok: true, token: "jwt", expiresIn: 60 });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe(
    "https://runtime.test/api/v1/public/auth/staff/login/verify",
  );
});
it("maps a wrong code", async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValue(Response.json({ error: { code: "INVALID_CODE" } }, { status: 401 }));
  expect(
    await verifyLoginCode({
      runtimeUrl: "https://runtime.test",
      tenantId: "t",
      via: "staff",
      challenge: "s",
      code: "0",
      fetchImpl,
    }),
  ).toEqual({ ok: false, reason: "code" });
});
