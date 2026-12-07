import type { IdGenerator } from "@platform/contracts";
import { UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { StaffDirectoryEntry } from "../domain/staff-directory";
import { Tenant, type TenantStatus } from "../domain/tenant";
import { TenantSlug } from "../domain/value-objects/tenant-slug";
import {
  InMemoryStaffDirectoryRepository,
  InMemoryTenantRepository,
} from "../infrastructure/in-memory-repositories";
import { TenancyEventTranslator } from "../infrastructure/tenancy-event-translator";

/** Low-entropy UUID fixture ids: `00000000-0000-4000-8000-00000000000N`. */
export function merchantId(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/**
 * A lettered low-entropy UUID, for tests that must see case handling (`.toUpperCase()` changes it).
 * The decimal `merchantId(n)` ids contain no letters, so upper-casing them is a no-op.
 */
export const LETTERED_MERCHANT_ID = "00000000-0000-4000-8000-00000000000a";

export function isoAt(day: number, ms = 0): Date {
  return new Date(Date.UTC(2026, 0, day, 0, 0, 0, ms));
}

export interface MerchantFixtureInput {
  readonly n: number;
  /** Overrides the decimal `merchantId(n)` (e.g. {@link LETTERED_MERCHANT_ID}). */
  readonly id?: string;
  readonly name: string;
  readonly slug?: string;
  readonly status?: TenantStatus;
  readonly createdAt: Date;
}

/** In-memory tenancy repositories whose clock the test drives (one `createdAt` per save). */
export function merchantHarness() {
  let current = isoAt(1);
  const now = () => current;
  const ids: IdGenerator = { generate: () => "00000000-0000-4000-8000-0000000000ff" };
  const outbox = new OutboxWriter({
    store: new InMemoryOutboxStore(),
    translator: new TenancyEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock: { now },
    producer: "tenancy",
  });
  const context = rootEventContext(ids, "platform");
  const tenants = new InMemoryTenantRepository({ outbox, context, now });
  const staffDirectory = new InMemoryStaffDirectoryRepository({ now });

  async function addMerchant(input: MerchantFixtureInput): Promise<void> {
    const slug = TenantSlug.create(input.slug ?? `shop-${input.n}`);
    if (!slug.ok) throw new Error("fixture: invalid slug");
    current = input.createdAt;
    await tenants.save(
      Tenant.reconstitute(
        UniqueEntityId.from(input.id ?? merchantId(input.n)),
        slug.value,
        input.name,
        input.status ?? "active",
        "pooled",
        {},
        1,
      ),
    );
  }

  async function addStaff(input: {
    readonly email: string;
    readonly shopN?: number;
    /** Overrides `shopN` (a deliberately malformed shop id). */
    readonly shopId?: string;
    readonly createdAt: Date;
    readonly ownerExternalId?: string;
  }): Promise<void> {
    const created = StaffDirectoryEntry.createActive({
      email: input.email,
      shopId: input.shopId ?? merchantId(input.shopN ?? 0),
      ownerExternalId: input.ownerExternalId ?? `ext-${input.email}`,
    });
    if (!created.ok) throw new Error("fixture: invalid staff entry");
    current = input.createdAt;
    await staffDirectory.create(created.value);
  }

  return { tenants, staffDirectory, addMerchant, addStaff };
}
