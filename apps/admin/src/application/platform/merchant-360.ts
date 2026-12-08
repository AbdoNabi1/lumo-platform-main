import type { Logger } from "@platform/utils";
import type { PlatformMerchantRow, ShopDomainView } from "@platform/tenancy";
import {
  FACT_KEYS,
  ok,
  unavailable,
  type Fact,
  type MerchantFacts,
  type StoreFacts,
} from "./merchant-facts";
import { computeSetupProgress, type SetupProgress } from "./setup-progress";

/**
 * PA-1 (contract C5.3) — the platform admin's read-only Merchant 360. The assembler depends on
 * function ports only (no controller or repository objects), so nothing tenant-bearing is reachable
 * from the composed graph (ADR-0014 8f).
 */

export interface PlatformMerchantProfile {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: "active" | "suspended" | "cancelled";
  readonly createdAt: string;
}

export interface PlatformMerchantDomain {
  readonly host: string;
  readonly primary: boolean;
  readonly verified: boolean;
  readonly kind: "platform" | "custom";
}

/** GET /platform/merchants/:merchantId — 200 body. Every field is real or an explicit `unavailable`. */
export interface PlatformMerchant360 {
  readonly profile: PlatformMerchantProfile;
  /** The shop's owner (earliest staff-directory row); `null` when the shop has none. Only the email is exposed. */
  readonly owner: { readonly email: string } | null;
  /** Primary first, then host ascending; `unavailable/read_failed` when the read threw. */
  readonly domains: Fact<readonly PlatformMerchantDomain[]>;
  readonly facts: MerchantFacts;
  readonly setup: SetupProgress;
}

export interface PlatformMerchant360Ports {
  /** `null` ⇒ no such merchant. A rejection is NOT swallowed (the profile is the page). */
  readonly findMerchant: (merchantId: string) => Promise<PlatformMerchantRow | null>;
  readonly listDomains: (merchantId: string) => Promise<readonly ShopDomainView[]>;
  readonly readStoreFacts: (merchantId: string) => Promise<StoreFacts>;
  readonly logger: Pick<Logger, "error">;
}

export type PlatformMerchant360Result =
  { readonly kind: "ok"; readonly value: PlatformMerchant360 } | { readonly kind: "not_found" };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : "unknown error";

const toDomain = (view: ShopDomainView): PlatformMerchantDomain => ({
  host: view.hostname,
  primary: view.isPrimary,
  verified: view.status === "verified",
  kind: view.kind,
});

const byPrimaryThenHost = (a: PlatformMerchantDomain, b: PlatformMerchantDomain): number => {
  if (a.primary !== b.primary) return a.primary ? -1 : 1;
  if (a.host === b.host) return 0;
  return a.host < b.host ? -1 : 1;
};

const allUnavailable = (): StoreFacts => {
  const failed = unavailable("read_failed");
  const entries = FACT_KEYS.map((key) => [key, failed] as const);
  return Object.fromEntries(entries) as unknown as StoreFacts;
};

/**
 * The caller has ALREADY validated `merchantId` and excluded the platform tenant. Step 1 uses the
 * request spelling; every later read and log field uses the id Postgres returned (`row.id`).
 */
export async function assemblePlatformMerchant360(
  ports: PlatformMerchant360Ports,
  merchantId: string,
): Promise<PlatformMerchant360Result> {
  const row = await ports.findMerchant(merchantId);
  if (row === null) return { kind: "not_found" };
  const storedId = row.id;

  let domains: Fact<readonly PlatformMerchantDomain[]>;
  try {
    const list = await ports.listDomains(storedId);
    domains = ok(list.map(toDomain).sort(byPrimaryThenHost));
  } catch (error) {
    ports.logger.error("platform merchant 360 read failed", {
      merchantId: storedId,
      part: "domains",
      error: messageOf(error),
    });
    domains = unavailable("read_failed");
  }

  let storeFacts: StoreFacts;
  try {
    storeFacts = await ports.readStoreFacts(storedId);
  } catch (error) {
    ports.logger.error("platform merchant 360 read failed", {
      merchantId: storedId,
      part: "facts",
      error: messageOf(error),
    });
    storeFacts = allUnavailable();
  }

  const customDomainVerified: Fact<boolean> =
    domains.status === "ok"
      ? ok(domains.value.some((domain) => domain.kind === "custom" && domain.verified))
      : unavailable("read_failed");
  const facts: MerchantFacts = { ...storeFacts, customDomainVerified };

  return {
    kind: "ok",
    value: {
      profile: {
        id: storedId,
        slug: row.slug,
        name: row.name,
        status: row.status,
        createdAt: row.createdAt,
      },
      owner: row.ownerEmail === null ? null : { email: row.ownerEmail },
      domains,
      facts,
      setup: computeSetupProgress(facts),
    },
  };
}
