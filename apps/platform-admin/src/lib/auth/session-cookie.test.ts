import { beforeEach, expect, it } from "vitest";
import { NextResponse } from "next/server";
import { clearSessionCookie, setSessionCookie } from "./session-cookie";
beforeEach(() => expect.hasAssertions());
it("sets and clears a host-only secure session cookie", () => {
  const set = setSessionCookie(NextResponse.next(), { token: "abc", expiresIn: 60 }).cookies.get(
    "morbeh_platform_session",
  );
  expect(set).toMatchObject({
    value: "abc",
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60,
  });
  expect(set?.domain).toBeUndefined();
  const clear = clearSessionCookie(NextResponse.next()).cookies.get("morbeh_platform_session");
  expect(clear).toMatchObject({
    value: "",
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  expect(clear?.domain).toBeUndefined();
});
