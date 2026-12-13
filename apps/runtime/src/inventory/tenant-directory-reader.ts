import { runReadScoped } from "@platform/db";
import type { RuntimeCore } from "../composition";

/** The literal page size of the reconciler's tenant sweep (one page per tick; `normalizePageSize`'s clamp is not used). */
export const TENANT_DIRECTORY_PAGE_SIZE = 50;

export interface TenantDirectoryPage {
  /** Merchant tenant ids (`tenancy.tenants.id`), ascending. */
  readonly ids: readonly string[];
  /** Pass as `after` to read the following page; `null` when this page ended the directory. */
  readonly next: string | null;
}

/**
 * One page of the tenant directory (`tenancy.tenants`), read under the PLATFORM scope.
 *
 * `tenancy.tenants` is a platform-scoped table: a row's own `tenant_id` is the platform owner and its `id` is the
 * merchant's tenant scope (the value every merchant-owned row carries as `tenant_id`). The table is under RLS like every
 * table with a `tenant_id` column, so the read MUST run with `app.tenant_id = core.platformTenantId`; a bare read under an
 * enforcing role sees nothing. The predicate and order are exactly those of `PrismaTenantRepository.list`
 * (`services/tenancy/src/infrastructure/prisma-repositories.ts`), which this does not construct: its dependencies need
 * an outbox writer and an event context that the worker has no use for. `tenant-directory-reader.test.ts` pins the
 * equivalence by running the same rows through both.
 *
 * Suspended and cancelled merchants are INCLUDED on purpose — their outstanding stock obligations survive the status.
 * Never discover tenants with `SELECT DISTINCT tenant_id` over merchant tables and never rely on BYPASSRLS.
 *
 * The platform scope comes from `core.platformTenantId`, never from configuration read here.
 */
export async function readTenantDirectoryPage(
  core: Pick<RuntimeCore, "prisma" | "platformTenantId">,
  after?: string,
  first: number = TENANT_DIRECTORY_PAGE_SIZE,
): Promise<TenantDirectoryPage> {
  const platformTenantId = core.platformTenantId;
  const rows = await runReadScoped(core.prisma, platformTenantId, (tx) =>
    tx.tenant.findMany({
      where: { tenantId: platformTenantId, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take: first + 1,
      select: { id: true },
    }),
  );
  const ids = rows.slice(0, first).map((row) => row.id);
  const last = ids.at(-1);
  return { ids, next: rows.length > first && last !== undefined ? last : null };
}
