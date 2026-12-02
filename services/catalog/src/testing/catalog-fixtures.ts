import { Money, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { Product } from "../domain/product";
import { BrandRef } from "../domain/value-objects/brand-ref";
import { MediaRef } from "../domain/value-objects/media-ref";
import { ProductDetails } from "../domain/value-objects/product-details";
import { PublishState, type PublishStateValue } from "../domain/value-objects/publish-state";
import { Sku } from "../domain/value-objects/sku";
import { Slug } from "../domain/value-objects/slug";
import { VariantSelection } from "../domain/value-objects/variant-selection";
import { DEFAULT_VARIANT_ATTRIBUTES, Variant, type VariantAttributes } from "../domain/variant";
import { CatalogEventTranslator } from "../infrastructure/catalog-event-translator";
import { InMemoryProductRepository } from "../infrastructure/in-memory-product-repository";

/**
 * Low-entropy, gitleaks-safe fixtures for the catalog read tests (contracts appendix §1). UUID-shaped so the
 * `@db.Uuid` keyset validators accept them, monotonic so keyset tests are deterministic.
 */
export const fid = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export const TENANT_A = "tenant-a";
export const TENANT_B = "tenant-b";

function must<T>(result: { readonly ok: boolean; readonly value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("invalid catalog fixture");
  return result.value;
}

export interface VariantFixture {
  readonly id: string;
  readonly sku: string;
  readonly selection?: Readonly<Record<string, string>>;
  readonly tracksInventory?: boolean;
  readonly inventoryPolicy?: "deny" | "continue";
  readonly barcode?: string;
  readonly mediaRef?: string;
}

export interface ProductFixture {
  readonly id: string;
  readonly name: string;
  readonly variants: readonly VariantFixture[];
  readonly status?: PublishStateValue;
  readonly media?: readonly string[];
  readonly deleted?: boolean;
  readonly brandId?: string;
  readonly productType?: string;
  readonly tags?: readonly string[];
}

export function buildProduct(fixture: ProductFixture): Product {
  const variants = fixture.variants.map((v) => {
    const attributes: VariantAttributes = {
      ...DEFAULT_VARIANT_ATTRIBUTES,
      tracksInventory: v.tracksInventory ?? true,
      inventoryPolicy: v.inventoryPolicy ?? "deny",
      barcode: v.barcode ?? null,
    };
    return Variant.create(
      UniqueEntityId.from(v.id),
      must(Sku.create(v.sku)),
      must(Money.create(1000, "USD")),
      v.selection === undefined ? null : must(VariantSelection.create(v.selection)),
      attributes,
      v.mediaRef ?? null,
    );
  });
  const details =
    fixture.productType === undefined && fixture.tags === undefined
      ? ProductDetails.empty()
      : must(
          ProductDetails.create({
            description: null,
            productType: fixture.productType ?? null,
            tags: fixture.tags ?? [],
          }),
        );
  return Product.reconstitute(
    UniqueEntityId.from(fixture.id),
    must(Sku.create(`P-${fixture.id.slice(-6)}`)),
    fixture.name,
    must(Slug.create(`p-${fixture.id.slice(-6)}`)),
    PublishState.from(fixture.status ?? "draft"),
    null,
    fixture.brandId === undefined ? null : must(BrandRef.create(fixture.brandId)),
    [],
    [],
    null,
    variants,
    (fixture.media ?? []).map((assetId) => must(MediaRef.create(assetId))),
    fixture.deleted ?? false,
    1,
    details,
  );
}

/** An in-memory product repository plus the helper that seeds it. */
export function createProductRepository(): {
  readonly repo: InMemoryProductRepository;
  readonly seed: (tenantId: string, ...fixtures: readonly ProductFixture[]) => Promise<void>;
} {
  let counter = 0;
  const outbox = new OutboxWriter({
    store: new InMemoryOutboxStore(),
    translator: new CatalogEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock: { now: () => new Date("2026-12-02T10:00:00.000Z") },
    producer: "catalog",
  });
  const context = rootEventContext({ generate: () => `evt-${(counter += 1)}` });
  const repo = new InMemoryProductRepository({ outbox, context });
  return {
    repo,
    seed: async (tenantId, ...fixtures) => {
      for (const fixture of fixtures) await repo.save(buildProduct(fixture), tenantId);
    },
  };
}
