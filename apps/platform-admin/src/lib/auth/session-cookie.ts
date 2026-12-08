import type { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_COOKIE_ATTRIBUTES } from "./config";
export function setSessionCookie(
  response: NextResponse,
  result: { readonly token: string; readonly expiresIn: number },
): NextResponse {
  response.cookies.set(SESSION_COOKIE, result.token, {
    ...SESSION_COOKIE_ATTRIBUTES,
    maxAge: result.expiresIn,
  });
  return response;
}
export function clearSessionCookie(response: NextResponse): NextResponse {
  response.cookies.set(SESSION_COOKIE, "", { ...SESSION_COOKIE_ATTRIBUTES, maxAge: 0 });
  return response;
}
