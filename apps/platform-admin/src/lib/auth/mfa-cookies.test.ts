import { beforeEach, expect, it } from "vitest";
import { NextResponse } from "next/server";
import {
  clearMfaCookies,
  clearSetupCookies,
  isMfaVia,
  setMfaCookies,
  setSetupCookies,
} from "./mfa-cookies";
beforeEach(() => expect.hasAssertions());
it("sets capped secure staff challenge cookies", () => {
  const response = setMfaCookies(NextResponse.next(), {
    challenge: "signed",
    via: "staff",
    expiresIn: 900,
  });
  expect(response.cookies.get("morbeh_platform_mfa_challenge")).toMatchObject({
    value: "signed",
    maxAge: 600,
    httpOnly: true,
    secure: true,
    path: "/",
    sameSite: "lax",
  });
  expect(response.cookies.get("morbeh_platform_mfa_via")?.value).toBe("staff");
  expect(isMfaVia("merchant")).toBe(false);
});
it("sets setup and clears both challenge types", () => {
  const response = setSetupCookies(NextResponse.next(), {
    setupChallenge: "s",
    via: "staff",
    expiresIn: 700,
  });
  expect(response.cookies.get("morbeh_platform_mfa_setup")?.maxAge).toBe(600);
  expect(clearSetupCookies(response).cookies.get("morbeh_platform_mfa_setup")?.maxAge).toBe(0);
  expect(clearMfaCookies(response).cookies.get("morbeh_platform_mfa_challenge")?.maxAge).toBe(0);
});
