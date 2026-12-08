import { NextResponse, type NextRequest } from "next/server";
import { clearSessionCookie } from "@/lib/auth/session-cookie";
import { publicOrigin } from "@/lib/public-origin";
export function GET(request: NextRequest): NextResponse {
  return clearSessionCookie(NextResponse.redirect(new URL("/login", publicOrigin(request))));
}
