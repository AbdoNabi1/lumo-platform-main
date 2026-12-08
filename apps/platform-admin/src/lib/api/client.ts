import { readSession } from "@/lib/auth/session";
import { runtimeApiUrl } from "@/lib/auth/config";
import { fetchJsonWithTimeout } from "@/lib/fetch-with-timeout";
export type ApiResult<T> =
  | { readonly outcome: "ok"; readonly data: T }
  | { readonly outcome: "unauthorized"; readonly status?: number }
  | { readonly outcome: "not_found" }
  | {
      readonly outcome: "error";
      readonly message: string;
      readonly status?: number;
      readonly code?: string;
    };
export function isPlatformModeOff<T>(result: ApiResult<T>): boolean {
  return result.outcome === "error" && result.status === 503 && result.code === "PLATFORM_MODE_OFF";
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
export async function getPlatformApi<T>(
  path: string,
  isValid: (value: unknown) => value is T,
  options: { readonly timeoutMs?: number } = {},
): Promise<ApiResult<T>> {
  const session = await readSession();
  if (session === null) return { outcome: "unauthorized" };
  try {
    const response = await fetchJsonWithTimeout(
      `${runtimeApiUrl()}${path}`,
      {
        headers: { "x-tenant-id": session.tenantId, authorization: `Bearer ${session.token}` },
        cache: "no-store",
      },
      options.timeoutMs,
    );
    if (response.status === 401 || response.status === 403)
      return { outcome: "unauthorized", status: response.status };
    if (response.status === 404) return { outcome: "not_found" };
    if (!response.ok) {
      const outer = record(response.body);
      const code = outer["code"] ?? record(outer["error"])["code"];
      return {
        outcome: "error",
        message: `Platform API responded with status ${response.status}`,
        status: response.status,
        ...(typeof code === "string" ? { code } : {}),
      };
    }
    return isValid(response.body)
      ? { outcome: "ok", data: response.body }
      : { outcome: "error", message: "Platform API returned an unexpected response shape" };
  } catch (error) {
    return {
      outcome: "error",
      message:
        error instanceof Error && error.message
          ? error.message
          : "Network error reaching the platform API",
    };
  }
}
