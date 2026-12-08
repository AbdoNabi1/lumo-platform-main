import { beforeEach, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";
beforeEach(() => expect.hasAssertions());
it("clears the host-only session and redirects to login", async () => {
  const response = await GET(new NextRequest("https://platform.example/logout"));
  expect(response.headers.get("location")).toBe("https://platform.example/login");
  expect(response.cookies.get("morbeh_platform_session")).toMatchObject({
    maxAge: 0,
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
  });
  expect(response.cookies.get("morbeh_platform_session")?.domain).toBeUndefined();
});
