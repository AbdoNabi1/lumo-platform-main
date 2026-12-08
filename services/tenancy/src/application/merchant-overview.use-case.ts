import type { UseCase } from "@platform/application";
import { ok, type Result } from "@platform/types";
import type { DomainError } from "@platform/utils";
import type { StaffDirectoryRepository, TenantRepository } from "../domain/repositories";
import { toMerchantRow, type PlatformOverview } from "./merchant-directory";

export interface GetPlatformOverviewDeps {
  readonly tenants: TenantRepository;
  readonly staffDirectory: StaffDirectoryRepository;
}

const NEWEST_COUNT = 5;

/** Merchant counts by status plus the newest five merchants (platform staff). */
export class GetPlatformOverview implements UseCase<
  Record<string, never>,
  PlatformOverview,
  DomainError
> {
  private readonly deps: GetPlatformOverviewDeps;

  constructor(deps: GetPlatformOverviewDeps) {
    this.deps = deps;
  }

  async execute(): Promise<Result<PlatformOverview, DomainError>> {
    const counts = await this.deps.tenants.countByStatus();
    const newest = await this.deps.tenants.search({ limit: NEWEST_COUNT });
    const owners = await this.deps.staffDirectory.ownerEmailsOf(
      newest.items.map((record) => record.tenant.id.toString()),
    );
    return ok({
      total: counts.active + counts.suspended + counts.cancelled,
      byStatus: {
        active: counts.active,
        suspended: counts.suspended,
        cancelled: counts.cancelled,
      },
      newest: newest.items.map((record) => toMerchantRow(record, owners)),
    });
  }
}
