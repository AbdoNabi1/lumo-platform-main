import type { UseCase } from "@platform/application";
import { normalizePageSize } from "@platform/repository";
import type { Paginated } from "@platform/types";
import { err, ok, type Result } from "@platform/types";
import { ValidationError, type DomainError } from "@platform/utils";
import type { CatalogVariantEntry, VariantListReader } from "../domain/variant-list-reader";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ListVariantsInput {
  /** ADR-0014: the caller's verified tenant. */
  readonly tenantId: string;
  readonly query?: string;
  readonly tracked?: boolean;
  /** A variant UUID; anything else is a 422 on field `after`. */
  readonly after?: string;
  /** Default 50, clamped 1..100. */
  readonly first?: number;
}

export interface ListVariantsDeps {
  readonly variants: VariantListReader;
}

/** Wave 3a-2 T3-A: one flat page of variants (with product facts) for the Inventory page. */
export class ListVariants implements UseCase<
  ListVariantsInput,
  Paginated<CatalogVariantEntry>,
  DomainError
> {
  private readonly deps: ListVariantsDeps;

  constructor(deps: ListVariantsDeps) {
    this.deps = deps;
  }

  async execute(
    input: ListVariantsInput,
  ): Promise<Result<Paginated<CatalogVariantEntry>, DomainError>> {
    if (input.after !== undefined && !UUID_PATTERN.test(input.after)) {
      return err(
        new ValidationError("Invalid cursor", [
          { field: "after", message: "must be a variant id" },
        ]),
      );
    }
    const query = input.query?.trim();
    const page = await this.deps.variants.listVariants(
      {
        first: normalizePageSize(input.first),
        ...(query !== undefined && query.length > 0 ? { query } : {}),
        ...(input.tracked !== undefined ? { tracked: input.tracked } : {}),
        ...(input.after !== undefined ? { after: input.after } : {}),
      },
      input.tenantId,
    );
    return ok(page);
  }
}
