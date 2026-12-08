import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import type { StaffDirectoryRepository, TenantRepository } from "../domain/repositories";
import { isTenantUuid } from "./merchant-cursor";
import { toMerchantRow, type PlatformMerchantRow } from "./merchant-directory";

export interface GetMerchantProfileInput {
  readonly merchantId: string;
}

export interface GetMerchantProfileDeps {
  readonly tenants: TenantRepository;
  readonly staffDirectory: StaffDirectoryRepository;
}

/** One merchant row (with `createdAt` and the account-holder email) for the Merchant 360 route. */
export class GetMerchantProfile implements UseCase<
  GetMerchantProfileInput,
  PlatformMerchantRow,
  DomainError
> {
  private readonly deps: GetMerchantProfileDeps;

  constructor(deps: GetMerchantProfileDeps) {
    this.deps = deps;
  }

  async execute(input: GetMerchantProfileInput): Promise<Result<PlatformMerchantRow, DomainError>> {
    // A non-UUID id never reaches Prisma (a uuid column would raise P2023 → 500).
    if (!isTenantUuid(input.merchantId)) return err(new NotFoundError("Merchant not found"));
    const record = await this.deps.tenants.findRecord(input.merchantId.toLowerCase());
    if (record === null) return err(new NotFoundError("Merchant not found"));
    // The owner is read by the STORED id, not by the spelling the caller used.
    const owners = await this.deps.staffDirectory.ownerEmailsOf([record.tenant.id.toString()]);
    return ok(toMerchantRow(record, owners));
  }
}
