import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import type { StaffDirectoryRepository, TenantRepository } from "../domain/repositories";
import { normaliseEmail } from "../domain/staff-directory";
import type { TenantStatus } from "../domain/tenant";
import { toMerchantRow, type PlatformMerchantPage } from "./merchant-directory";
import { decodeMerchantCursor, encodeMerchantCursor, isTenantUuid } from "./merchant-cursor";

export interface SearchMerchantsInput {
  /** Trimmed + NFC + non-empty (the route does this); re-checked here for length only. */
  readonly q?: string;
  readonly status?: TenantStatus;
  /** Opaque cursor from a previous page. */
  readonly after?: string;
  /** Default 25, valid 1..100. */
  readonly limit?: number;
}

export interface SearchMerchantsDeps {
  readonly tenants: TenantRepository;
  readonly staffDirectory: StaffDirectoryRepository;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_TERM_CODE_POINTS = 200;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EMPTY_PAGE: PlatformMerchantPage = {
  items: [],
  pageInfo: { hasNextPage: false, endCursor: null },
  total: 0,
};

/**
 * Platform staff merchant search. Free text matches name/slug; an email-shaped term matches only a
 * shop's OWNER email (an invited teammate's address finds nothing, OD-5).
 */
export class SearchMerchants implements UseCase<
  SearchMerchantsInput,
  PlatformMerchantPage,
  DomainError
> {
  private readonly deps: SearchMerchantsDeps;

  constructor(deps: SearchMerchantsDeps) {
    this.deps = deps;
  }

  async execute(input: SearchMerchantsInput): Promise<Result<PlatformMerchantPage, DomainError>> {
    const limit = input.limit ?? DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return err(
        new ValidationError("Invalid limit", [
          { field: "limit", message: "must be an integer from 1 to 100" },
        ]),
      );
    }
    const after = input.after === undefined ? undefined : decodeMerchantCursor(input.after);
    if (after === null) {
      return err(
        new ValidationError("Invalid cursor", [
          { field: "after", message: "is not a valid cursor" },
        ]),
      );
    }
    const q = input.q;
    if (q !== undefined && [...q].length > MAX_TERM_CODE_POINTS) {
      return err(
        new ValidationError("Invalid search term", [
          { field: "q", message: "must be at most 200 characters" },
        ]),
      );
    }

    let text: string | undefined;
    let ids: readonly string[] | undefined;
    if (q !== undefined && EMAIL_SHAPE.test(q.trim())) {
      const owned = await this.ownedShopId(normaliseEmail(q));
      if (owned === null) return ok(EMPTY_PAGE);
      ids = [owned];
    } else if (q !== undefined) {
      text = q;
    }

    const result = await this.deps.tenants.search({
      ...(text === undefined ? {} : { text }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(ids === undefined ? {} : { ids }),
      ...(after === undefined ? {} : { after }),
      limit,
    });
    const owners = await this.deps.staffDirectory.ownerEmailsOf(
      result.items.map((record) => record.tenant.id.toString()),
    );
    const items = result.items.map((record) => toMerchantRow(record, owners));
    const last = result.items[result.items.length - 1];
    return ok({
      items,
      pageInfo: {
        hasNextPage: result.hasNextPage,
        endCursor:
          last === undefined
            ? null
            : encodeMerchantCursor({ createdAt: last.createdAt, id: last.tenant.id.toString() }),
      },
      total: result.total,
    });
  }

  /** The shop whose OWNER has this (already normalised) email, or `null`. */
  private async ownedShopId(email: string): Promise<string | null> {
    const entry = await this.deps.staffDirectory.findByEmail(email);
    if (entry === null || !isTenantUuid(entry.shopId)) return null;
    const owners = await this.deps.staffDirectory.ownerEmailsOf([entry.shopId]);
    return owners.get(entry.shopId) === entry.email ? entry.shopId.toLowerCase() : null;
  }
}
