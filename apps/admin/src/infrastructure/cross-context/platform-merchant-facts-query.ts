import type { Clock } from "@platform/contracts";
import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import { FIRST_ORDER_NUMBER } from "@platform/orders";
import { OWNER_ROLE_KEY, STAFF_IDENTIFIER_PREFIX, STAFF_ROLES } from "@platform/security";
import { ValidationError, type Logger } from "@platform/utils";
import {
  isMerchantId,
  ok,
  unavailable,
  type Fact,
  type PlatformMerchantFactsPort,
  type SiteType,
  type StoreFacts,
} from "../../application/platform/merchant-facts";

/**
 * PA-1 (contract C4) — the per-merchant store facts of the platform admin's Merchant 360, read
 * with static, parameterised SQL across bounded contexts (tenancy, security, orders, catalog,
 * identity, payments, shipping, online store). This is the ONE place the platform console reads
 * another shop's tables, so the rules are strict and pinned by tests:
 *
 *  - every statement is a constant string; the merchant id is the bound `$1` and never part of the
 *    SQL text; every table alias carries `"tenant_id" = $1` (the predicate IS the isolation while
 *    the database role bypasses RLS, ADR-0014);
 *  - one `runReadScoped` transaction per statement, run one after the other: a failing statement
 *    aborts its Postgres transaction, so sharing one would fail every later fact too;
 *  - a fact that cannot be read is `unavailable`, never 0 / false / empty; one failed fact never
 *    fails the others or the read;
 *  - nothing sensitive is selected: sealed provider/carrier credentials, password hashes, staff
 *    emails, customer rows and order rows (beyond one `created_at`) are never read.
 */

export interface PlatformMerchantFactsQueryDeps {
  readonly prisma: Database;
  /** `now` for the role-assignment expiry. */
  readonly clock: Clock;
  readonly logger: Pick<Logger, "error">;
}

export interface FactStatement {
  readonly sql: string;
  /** Every table alias of `sql`; each one is filtered by `"tenant_id" = $1`. */
  readonly aliases: readonly string[];
  readonly params: (merchantId: string, now: Date) => readonly unknown[];
}

const merchantOnly = (merchantId: string): readonly unknown[] => [merchantId];
const staffIdentifierPattern = `${STAFF_IDENTIFIER_PREFIX}%`;

export type StatementName =
  | "storeSettings"
  | "staff"
  | "lastSignIn"
  | "orderCounter"
  | "lastOrder"
  | "products"
  | "customers"
  | "paymentSettings"
  | "carrierSettings"
  | "theme"
  | "shippingZones";

export const FACT_STATEMENTS: Readonly<Record<StatementName, FactStatement>> = {
  /** S1 → siteType, currency, timezone. Index: PK `store_settings_pkey (tenant_id)`. */
  storeSettings: {
    sql: `SELECT s."site_type" AS site_type, s."currency" AS currency, s."timezone" AS timezone
FROM "tenancy"."store_settings" s
WHERE s."tenant_id" = $1`,
    aliases: ["s"],
    params: merchantOnly,
  },
  /** S2 → staffCount: credentialed, active, unexpired owner/staff role holders (`ListStaff` rule). */
  staff: {
    sql: `SELECT COUNT(DISTINCT p."id")::int AS staff_count
FROM "security"."principals" p
JOIN "security"."password_credentials" pc
  ON pc."tenant_id" = p."tenant_id" AND pc."principal_external_id" = p."external_id"
JOIN "security"."role_assignments" ra
  ON ra."tenant_id" = p."tenant_id" AND ra."principal_ref" = p."id"::text
WHERE p."tenant_id" = $1
  AND pc."tenant_id" = $1
  AND ra."tenant_id" = $1
  AND p."status" = 'active'
  AND pc."identifier" LIKE $2
  AND ra."status" = 'active'
  AND ra."role_key" = ANY($3::text[])
  AND (ra."expires_at" IS NULL OR ra."expires_at" > $4::timestamp)`,
    aliases: ["p", "pc", "ra"],
    params: (merchantId, now) => [
      merchantId,
      staffIdentifierPattern,
      [OWNER_ROLE_KEY, ...STAFF_ROLES],
      now.toISOString(),
    ],
  },
  /** S3 → lastStaffSignInAt: newest session of any principal that owns a `staff:` credential. */
  lastSignIn: {
    sql: `SELECT MAX(s."established_at") AS last_signin_at
FROM "security"."sessions" s
JOIN "security"."principals" p
  ON p."tenant_id" = s."tenant_id" AND p."id"::text = s."principal_ref"
WHERE s."tenant_id" = $1
  AND p."tenant_id" = $1
  AND EXISTS (
    SELECT 1
    FROM "security"."password_credentials" pc
    WHERE pc."tenant_id" = $1
      AND pc."principal_external_id" = p."external_id"
      AND pc."identifier" LIKE $2
  )`,
    aliases: ["s", "p", "pc"],
    params: (merchantId) => [merchantId, staffIdentifierPattern],
  },
  /** S4 → ordersPlaced (and the gate of S5). Index: PK `order_number_counters_pkey`. */
  orderCounter: {
    sql: `SELECT c."last_number" AS last_number
FROM "orders"."order_number_counters" c
WHERE c."tenant_id" = $1`,
    aliases: ["c"],
    params: merchantOnly,
  },
  /** S5 → lastOrderAt: the order carrying the counter's number (a unique-key point lookup). */
  lastOrder: {
    sql: `SELECT o."created_at" AS created_at
FROM "orders"."orders" o
JOIN "orders"."order_number_counters" c
  ON c."tenant_id" = o."tenant_id" AND o."order_number" = c."last_number"::text
WHERE c."tenant_id" = $1
  AND o."tenant_id" = $1`,
    aliases: ["o", "c"],
    params: merchantOnly,
  },
  /** S6 → productCount: not soft-deleted, any publish state. */
  products: {
    sql: `SELECT COUNT(*)::int AS product_count
FROM "catalog"."products" p
WHERE p."tenant_id" = $1
  AND p."deleted_at" IS NULL`,
    aliases: ["p"],
    params: merchantOnly,
  },
  /** S7 → customerCount: not soft-deleted, guests included. */
  customers: {
    sql: `SELECT COUNT(*)::int AS customer_count
FROM "identity"."customers" c
WHERE c."tenant_id" = $1
  AND c."deleted_at" IS NULL`,
    aliases: ["c"],
    params: merchantOnly,
  },
  /** S8 → enabledPaymentMethods. Selects `enabled_methods` only; sealed provider settings never. */
  paymentSettings: {
    sql: `SELECT m."enabled_methods" AS enabled_methods
FROM "payments"."merchant_payment_settings" m
WHERE m."tenant_id" = $1`,
    aliases: ["m"],
    params: merchantOnly,
  },
  /** S9 → enabledCarriers. Selects `enabled_carriers` only; sealed carrier settings never. */
  carrierSettings: {
    sql: `SELECT m."enabled_carriers" AS enabled_carriers
FROM "shipping"."merchant_carrier_settings" m
WHERE m."tenant_id" = $1`,
    aliases: ["m"],
    params: merchantOnly,
  },
  /** S10 → themePublished: an unpublished theme is SQL NULL. */
  theme: {
    sql: `SELECT (t."published" IS NOT NULL) AS published
FROM "online_store"."storefront_themes" t
WHERE t."tenant_id" = $1`,
    aliases: ["t"],
    params: merchantOnly,
  },
  /** S11 → shippingZoneCount. */
  shippingZones: {
    sql: `SELECT COUNT(*)::int AS zone_count
FROM "shipping"."shipping_zones" z
WHERE z."tenant_id" = $1`,
    aliases: ["z"],
    params: merchantOnly,
  },
};

type Row = Readonly<Record<string, unknown>>;

const SITE_TYPES: readonly SiteType[] = ["store", "lead_site"];

/** `timestamp without time zone` holds UTC: a string without a zone designator is read as UTC. */
function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "string") throw new TypeError("timestamp expected");
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(value);
  return new Date(hasZone ? value : `${value.replace(" ", "T")}Z`).toISOString();
}

/** A count column (`COUNT(*)::int`) arrives as a number or a bigint; anything else is not a count. */
function toCount(value: unknown): number {
  const n = typeof value === "bigint" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
    throw new TypeError("count expected");
  }
  return n;
}

function stringList(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function invalidMerchantId(): ValidationError {
  return new ValidationError("Invalid merchant id", [
    { field: "merchantId", message: "must be a tenant id (uuid)" },
  ]);
}

export class PrismaPlatformMerchantFactsQuery implements PlatformMerchantFactsPort {
  private readonly deps: PlatformMerchantFactsQueryDeps;

  constructor(deps: PlatformMerchantFactsQueryDeps) {
    this.deps = deps;
  }

  async read(merchantId: string): Promise<StoreFacts> {
    if (!isMerchantId(merchantId)) throw invalidMerchantId();
    // One canonical form for every scope, bind and log field: the lower-case UUID.
    const id = merchantId.toLowerCase();
    const now = this.deps.clock.now();

    const settings = await this.storeSettings(id, now);
    const staffCount = await this.single(id, now, "staff", "staffCount", (row) =>
      ok(toCount(row["staff_count"])),
    );
    const lastStaffSignInAt = await this.single(id, now, "lastSignIn", "lastStaffSignInAt", (row) =>
      ok(row["last_signin_at"] === null ? null : toIso(row["last_signin_at"])),
    );
    const orders = await this.orders(id, now);
    const productCount = await this.single(id, now, "products", "productCount", (row) =>
      ok(toCount(row["product_count"])),
    );
    const customerCount = await this.single(id, now, "customers", "customerCount", (row) =>
      ok(toCount(row["customer_count"])),
    );
    const enabledPaymentMethods = await this.single(
      id,
      now,
      "paymentSettings",
      "enabledPaymentMethods",
      (row) => ok(stringList(row["enabled_methods"])),
      // No row: the merchant-facing API applies registry defaults this module cannot reproduce.
      () => unavailable("not_configured"),
    );
    const enabledCarriers = await this.single(
      id,
      now,
      "carrierSettings",
      "enabledCarriers",
      (row) => ok(stringList(row["enabled_carriers"])),
      // No row: the default is "none enabled" (`MerchantCarrierSettings.empty()`).
      () => ok<readonly string[]>([]),
    );
    const themePublished = await this.single(
      id,
      now,
      "theme",
      "themePublished",
      (row) => ok(row["published"] === true),
      () => ok(false),
    );
    const shippingZoneCount = await this.single(
      id,
      now,
      "shippingZones",
      "shippingZoneCount",
      (row) => ok(toCount(row["zone_count"])),
    );

    return {
      siteType: settings.siteType,
      currency: settings.currency,
      timezone: settings.timezone,
      staffCount,
      lastStaffSignInAt,
      ordersPlaced: orders.ordersPlaced,
      lastOrderAt: orders.lastOrderAt,
      productCount,
      customerCount,
      enabledPaymentMethods,
      enabledCarriers,
      themePublished,
      shippingZoneCount,
    };
  }

  /** One statement in its own tenant-scoped transaction. */
  private run(id: string, now: Date, name: StatementName): Promise<readonly Row[]> {
    const statement: FactStatement = FACT_STATEMENTS[name];
    return runReadScoped(this.deps.prisma, id, (client: TransactionClient) =>
      client.$queryRawUnsafe<Row[]>(statement.sql, ...statement.params(id, now)),
    );
  }

  private logFailure(id: string, fact: string, error: unknown): void {
    this.deps.logger.error("platform merchant fact read failed", {
      merchantId: id,
      fact,
      error: messageOf(error),
    });
  }

  private logInconsistent(id: string, fact: string, error: string): void {
    this.deps.logger.error("platform merchant facts inconsistent", {
      merchantId: id,
      fact,
      error,
    });
  }

  /**
   * One fact from one statement. `onNoRow` is the meaning of "no row" (default: the answer is
   * inconsistent, so unavailable); a throw anywhere is `unavailable/read_failed`, logged.
   */
  private async single<T>(
    id: string,
    now: Date,
    name: StatementName,
    fact: string,
    fromRow: (row: Row) => Fact<T>,
    onNoRow?: () => Fact<T>,
  ): Promise<Fact<T>> {
    try {
      const row = (await this.run(id, now, name))[0];
      if (row !== undefined) return fromRow(row);
      if (onNoRow !== undefined) return onNoRow();
      this.logInconsistent(id, fact, "no row");
      return unavailable("read_failed");
    } catch (error) {
      this.logFailure(id, fact, error);
      return unavailable("read_failed");
    }
  }

  /** S1: three facts from the store settings row. */
  private async storeSettings(
    id: string,
    now: Date,
  ): Promise<Pick<StoreFacts, "siteType" | "currency" | "timezone">> {
    try {
      const row = (await this.run(id, now, "storeSettings"))[0];
      if (row === undefined) {
        return {
          siteType: unavailable("not_configured"),
          currency: unavailable("not_configured"),
          timezone: unavailable("not_configured"),
        };
      }
      const siteType = SITE_TYPES.find((candidate) => candidate === row["site_type"]);
      if (siteType === undefined) {
        this.logInconsistent(id, "siteType", "unknown site type");
      }
      const text = (value: unknown, fact: string): Fact<string> => {
        if (typeof value === "string") return ok(value);
        this.logInconsistent(id, fact, "text expected");
        return unavailable("read_failed");
      };
      return {
        siteType: siteType === undefined ? unavailable("read_failed") : ok(siteType),
        currency: text(row["currency"], "currency"),
        timezone: text(row["timezone"], "timezone"),
      };
    } catch (error) {
      this.logFailure(id, "storeSettings", error);
      return {
        siteType: unavailable("read_failed"),
        currency: unavailable("read_failed"),
        timezone: unavailable("read_failed"),
      };
    }
  }

  /** S4 + S5: the order counter and, only when orders exist, the newest numbered order. */
  private async orders(
    id: string,
    now: Date,
  ): Promise<Pick<StoreFacts, "ordersPlaced" | "lastOrderAt">> {
    const failed = {
      ordersPlaced: unavailable("read_failed"),
      lastOrderAt: unavailable("read_failed"),
    } as const;

    let placed: number;
    try {
      const row = (await this.run(id, now, "orderCounter"))[0];
      if (row === undefined) return { ordersPlaced: ok(0), lastOrderAt: ok(null) };
      // Accepts number, bigint and numeric strings; nothing is clamped (a corrupt counter is
      // unavailable, never "0 orders").
      const lastNumber = Number(row["last_number"]);
      if (!Number.isSafeInteger(lastNumber) || lastNumber < FIRST_ORDER_NUMBER - 1) {
        this.logInconsistent(id, "ordersPlaced", "order counter out of range");
        return failed;
      }
      placed = lastNumber - (FIRST_ORDER_NUMBER - 1);
    } catch (error) {
      this.logFailure(id, "ordersPlaced", error);
      return failed;
    }
    if (placed === 0) return { ordersPlaced: ok(0), lastOrderAt: ok(null) };

    try {
      const row = (await this.run(id, now, "lastOrder"))[0];
      if (row === undefined) {
        this.logInconsistent(id, "lastOrderAt", "counter without order row");
        return { ordersPlaced: ok(placed), lastOrderAt: unavailable("read_failed") };
      }
      return { ordersPlaced: ok(placed), lastOrderAt: ok(toIso(row["created_at"])) };
    } catch (error) {
      this.logFailure(id, "lastOrderAt", error);
      return { ordersPlaced: ok(placed), lastOrderAt: unavailable("read_failed") };
    }
  }
}

/** No database wired (in-memory composition): every fact is `unavailable / not_configured`; never zero. */
export class UnavailablePlatformMerchantFacts implements PlatformMerchantFactsPort {
  read(merchantId: string): Promise<StoreFacts> {
    if (!isMerchantId(merchantId)) return Promise.reject(invalidMerchantId());
    const missing = unavailable("not_configured");
    return Promise.resolve({
      siteType: missing,
      currency: missing,
      timezone: missing,
      staffCount: missing,
      lastStaffSignInAt: missing,
      ordersPlaced: missing,
      lastOrderAt: missing,
      productCount: missing,
      customerCount: missing,
      enabledPaymentMethods: missing,
      enabledCarriers: missing,
      themePublished: missing,
      shippingZoneCount: missing,
    });
  }
}
