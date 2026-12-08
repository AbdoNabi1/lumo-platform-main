import type { FastifyInstance } from "fastify";
import { API, PASSWORD, PLATFORM, type Store } from "./multi-tenant-signup";

export interface FixtureStoreInput {
  readonly storeName: string;
  readonly email: string;
  /** The caller address the real per-address sign-up limiter keys on. */
  readonly remoteAddress: string;
}

/**
 * The same request as `publicSignupPost` + `signUpStoreOf` in `multi-tenant-signup.ts` (method, URL,
 * headers, payload with `PASSWORD`, `country: "EG"`, `siteType: "store"`), plus `remoteAddress`, so a
 * test can build a population of merchants from distinct addresses while the production limiter stays
 * exactly as configured. Requires 201 and returns the same `Store` shape as `signUpStoreOf`.
 */
export async function signUpFixtureStore(
  app: FastifyInstance,
  input: FixtureStoreInput,
): Promise<Store> {
  const res = await app.inject({
    method: "POST",
    url: `${API}/public/merchant-signup`,
    headers: { "content-type": "application/json", "x-tenant-id": PLATFORM },
    payload: {
      storeName: input.storeName,
      email: input.email,
      password: PASSWORD,
      country: "EG",
      siteType: "store",
    },
    remoteAddress: input.remoteAddress,
  });
  if (res.statusCode !== 201) {
    throw new Error(`sign-up of ${input.storeName} answered ${String(res.statusCode)}`);
  }
  const body = res.json<{
    tenantId: string;
    storeUrl: string;
    accessToken?: string;
    signInRequired?: boolean;
  }>();
  if (body.signInRequired !== undefined || body.accessToken === undefined) {
    throw new Error(`sign-up of ${input.storeName} did not sign the owner in`);
  }
  return {
    tenantId: body.tenantId,
    storeUrl: body.storeUrl,
    token: body.accessToken,
    email: input.email,
  };
}
