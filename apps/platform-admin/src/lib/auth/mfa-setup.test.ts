import { beforeEach, expect, it, vi } from "vitest";
import { startLoginSetup, confirmLoginSetup } from "./mfa-setup";
beforeEach(() => expect.hasAssertions());
const base = {
  runtimeUrl: "https://runtime.test",
  tenantId: "t",
  via: "staff" as const,
  setupChallenge: "s",
};
it("starts staff setup", async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValue(
      Response.json(
        { enrollmentId: "id", manualKey: "key", provisioningUri: "otpauth://totp/a" },
        { status: 201 },
      ),
    );
  expect(await startLoginSetup({ ...base, fetchImpl })).toMatchObject({
    ok: true,
    setup: { enrollmentId: "id" },
  });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe(
    "https://runtime.test/api/v1/public/auth/staff/login/setup/start",
  );
});
it("confirms setup and returns backup codes", async () => {
  const fetchImpl = vi
    .fn()
    .mockResolvedValue(Response.json({ accessToken: "jwt", expiresIn: 60, backupCodes: ["code"] }));
  expect(
    await confirmLoginSetup({ ...base, enrollmentId: "id", code: "123456", fetchImpl }),
  ).toEqual({ ok: true, token: "jwt", expiresIn: 60, backupCodes: ["code"] });
});
