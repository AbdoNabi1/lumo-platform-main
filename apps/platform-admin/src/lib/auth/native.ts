import {
  readMfaChallenge,
  readMfaSetupChallenge,
  type MfaChallenge,
  type MfaSetupChallenge,
} from "./mfa-challenge";
export type ExchangeResult =
  | { readonly ok: true; readonly token: string; readonly expiresIn: number }
  | { readonly ok: false; readonly reason: "invalid" | "unavailable" | "limited" }
  | ({ readonly ok: false; readonly reason: "mfa" } & MfaChallenge)
  | ({ readonly ok: false; readonly reason: "mfa_setup" } & MfaSetupChallenge);
export async function exchangePassword(input: {
  readonly runtimeUrl: string;
  readonly tenantId: string;
  readonly email: string;
  readonly password: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<ExchangeResult> {
  try {
    const response = await (input.fetchImpl ?? fetch)(
      `${input.runtimeUrl}/api/v1/public/auth/staff/login`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant-id": input.tenantId },
        body: JSON.stringify({ email: input.email, password: input.password }),
        cache: "no-store",
      },
    );
    if (response.status === 401) return { ok: false, reason: "invalid" };
    if (response.status === 429) return { ok: false, reason: "limited" };
    if (response.status === 403) {
      const body: unknown = await response.json().catch(() => null);
      const setup = readMfaSetupChallenge(body);
      return setup === null
        ? { ok: false, reason: "mfa", ...readMfaChallenge(body) }
        : { ok: false, reason: "mfa_setup", ...setup };
    }
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const body = (await response.json()) as { accessToken?: unknown; expiresIn?: unknown };
    if (typeof body.accessToken !== "string" || typeof body.expiresIn !== "number")
      return { ok: false, reason: "unavailable" };
    return { ok: true, token: body.accessToken, expiresIn: body.expiresIn };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}
