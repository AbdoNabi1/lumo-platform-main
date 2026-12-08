import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import type { WiredAdmin } from "../composition";

export const MERCHANT_STATUSES = ["active", "suspended", "cancelled"] as const;

const searchTerm = z
  .string()
  .transform((raw) => raw.normalize("NFC").trim())
  .refine((value) => [...value].length <= 200, { message: "must be at most 200 characters" })
  .transform((value) => (value === "" ? undefined : value))
  .optional();

export const merchantsQuery = z.object({
  q: searchTerm,
  status: z.enum(MERCHANT_STATUSES).optional(),
  after: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** A route-safe id: refuses anything that could be an injection probe; UUID-ness is decided later (→ 404, not 422). */
export const merchantIdParams = z.object({
  merchantId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
});

/**
 * Platform staff: merchant search and the overview. Composed ONLY inside the strict `platformRoutes()`
 * group of `admin-routes.ts` (strict pin + `platform:read`); never spread into the main route list.
 */
export function platformMerchantsRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "GET",
      path: "/platform/merchants",
      version: 1,
      permission: "platform:read",
      summary: "Platform staff: list/search merchants (cursor pagination, newest first)",
      schema: { querystring: merchantsQuery },
      handle: ({ query, context }) =>
        admin.tenancy.searchMerchants(context.principal, {
          ...(query.q === undefined ? {} : { q: query.q }),
          ...(query.status === undefined ? {} : { status: query.status }),
          ...(query.after === undefined ? {} : { after: query.after }),
          limit: query.limit,
        }),
    }),
    defineRoute({
      method: "GET",
      path: "/platform/overview",
      version: 1,
      permission: "platform:read",
      summary: "Platform staff: merchant counts by status and the newest five merchants",
      schema: {},
      handle: ({ context }) => admin.tenancy.platformOverview(context.principal),
    }),
    defineRoute({
      method: "GET",
      path: "/platform/merchants/:merchantId",
      version: 1,
      permission: "platform:read",
      summary:
        "Platform staff: one merchant's profile, owner, domains, store facts and setup progress (read-only)",
      schema: { params: merchantIdParams },
      handle: ({ params, context }) =>
        admin.platformMerchant360.get(context.principal, {
          merchantId: params.merchantId,
          platformTenantId: context.tenantId,
        }),
    }),
  ] as readonly RouteDefinition[];
}
