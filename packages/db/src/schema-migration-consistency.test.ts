import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Phase A.7 regression test — proves the `payments.refunds.status` schema/migration drift found
 * during the PostgreSQL production audit (`prisma.Refund.status` was declared required since the
 * Phase A.4 refund-concurrency remediation, but no migration ever created the column; see
 * `packages/db/prisma/schema/migrations/20260811010000_payments_refund_status_column`).
 *
 * `prisma validate` and `prisma migrate status` cannot catch this class of bug: `validate` only
 * checks the schema is internally well-formed, and `migrate status`/`migrate diff --exit-code`
 * need a live Postgres (shadow database) to compute drift — unavailable in this sandbox and not
 * exercised by any test in `services/payments` (unlike `services/orders`, payments has no
 * `DATABASE_URL_TEST`-gated repository test). This test statically replays every migration's DDL
 * against the `payments` schema's tables and asserts every non-optional scalar column the current
 * Prisma models expect was actually created by some migration. It would have failed before the
 * `20260811010000_payments_refund_status_column` migration was added, and passes after.
 */

const migrationsDir = join(import.meta.dirname, "..", "prisma", "schema", "migrations");

function columnsEverAddedTo(schema: string, table: string, sql: string): Set<string> {
  const columns = new Set<string>();
  const qualified = `"${schema}"."${table}"`;

  const createMatch = new RegExp(`CREATE TABLE ${qualified} \\(([\\s\\S]*?)\\n\\);`, "m").exec(sql);
  const createBody = createMatch?.[1];
  if (createBody !== undefined) {
    for (const line of createBody.split("\n")) {
      const columnMatch = /^\s*"(\w+)"\s+\S/.exec(line);
      const columnName = columnMatch?.[1];
      if (columnName !== undefined && !/^\s*CONSTRAINT\b/.test(line)) {
        columns.add(columnName);
      }
    }
  }

  // `ALTER TABLE <table> ADD COLUMN "a" ..., ADD COLUMN "b" ...;` — one statement can add several
  // columns across multiple lines, so capture the whole statement body up to its terminating `;`
  // and pull every `ADD COLUMN "x"` out of it, rather than anchoring on a single adjacent match.
  const alterStatementRegex = new RegExp(`ALTER TABLE ${qualified}\\s*\\n?([\\s\\S]*?);`, "g");
  for (const statement of sql.matchAll(alterStatementRegex)) {
    const body = statement[1];
    if (body === undefined) continue;
    for (const addColumn of body.matchAll(/ADD COLUMN\s+"(\w+)"/g)) {
      const columnName = addColumn[1];
      if (columnName !== undefined) columns.add(columnName);
    }
  }

  return columns;
}

describe("payments schema — migration history matches the Prisma model's required columns", () => {
  const migrationDirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const allMigrationSql = migrationDirs
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n");

  // Non-optional scalar columns declared on each `payments` schema model (packages/db/prisma/schema/payments.prisma),
  // mapped to their `@map`-ped column names. Relation fields and nullable (`?`) fields are excluded,
  // except the refund settlement columns: the generated client names them on every read.
  const expectedColumns: Record<string, readonly string[]> = {
    payment_intents: [
      "id",
      "tenant_id",
      "order_ref",
      "amount_minor",
      "currency",
      "status",
      "payment_method",
      "version",
      "created_at",
      "updated_at",
    ],
    payment_attempts: ["id", "tenant_id", "intent_id", "kind", "outcome", "occurred_at"],
    processed_webhooks: ["id", "tenant_id", "provider", "event_id", "received_at"],
    charges: ["id", "tenant_id", "intent_id", "psp_token", "amount_minor", "occurred_at"],
    refunds: [
      "id",
      "tenant_id",
      "intent_id",
      "amount_minor",
      "status",
      "occurred_at",
      "sent_at",
      "settled_at",
      "settled_by",
      "settlement_note",
      "failure_reason",
    ],
  };

  for (const [table, columns] of Object.entries(expectedColumns)) {
    it(`"payments"."${table}" — every required column was created by some migration`, () => {
      const actual = columnsEverAddedTo("payments", table, allMigrationSql);
      for (const column of columns) {
        expect(actual.has(column), `expected "payments"."${table}"."${column}" to exist`).toBe(
          true,
        );
      }
    });
  }
});

/**
 * The same static replay for `platform.outbox`. The Postgres event transport added `attempts`
 * (required) and `available_at` to the model; the generated client names them whenever it reads the
 * table, so a schema change with no migration behind it would break every outbox read in a
 * deployment while every test stayed green.
 */
describe("platform.outbox — migration history matches the Prisma model's columns", () => {
  const allMigrationSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n");

  /** Every scalar field on `OutboxEntry` (packages/db/prisma/schema/platform.prisma), by column name. */
  function modelColumns(): string[] {
    const schema = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "platform.prisma"),
      "utf-8",
    );
    const body = /model OutboxEntry \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
    const columns: string[] = [];
    for (const line of body.split("\n")) {
      const field = /^\s+(\w+)\s+\w+[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  it("reads the model's fields (guards the parser above against matching nothing)", () => {
    expect(modelColumns()).toEqual(
      expect.arrayContaining(["id", "topic", "payload", "status", "attempts", "available_at"]),
    );
  });

  it("every column the model declares was created by some migration", () => {
    const actual = columnsEverAddedTo("platform", "outbox", allMigrationSql);
    for (const column of modelColumns()) {
      expect(actual.has(column), `expected "platform"."outbox"."${column}" to exist`).toBe(true);
    }
  });
});

describe("tenancy.shop_domains — migration history matches the Prisma model (Plan 1A)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
    .join("\n");

  it("every required column was created by some migration", () => {
    const actual = columnsEverAddedTo("tenancy", "shop_domains", allSql);
    for (const column of [
      "id",
      "tenant_id",
      "shop_ref",
      "hostname",
      "kind",
      "status",
      "is_primary",
      "version",
      "created_at",
      "updated_at",
    ]) {
      expect(actual.has(column), `expected "tenancy"."shop_domains"."${column}"`).toBe(true);
    }
  });

  it("is RLS-forced with the tenant_isolation policy and one primary per shop", () => {
    expect(allSql).toContain('ALTER TABLE "tenancy"."shop_domains" FORCE ROW LEVEL SECURITY;');
    expect(allSql).toContain('CREATE POLICY tenant_isolation ON "tenancy"."shop_domains"');
    expect(allSql).toContain('CREATE UNIQUE INDEX "shop_domains_one_primary_per_shop"');
    expect(allSql).toContain('CREATE UNIQUE INDEX "shop_domains_hostname_key"');
  });
});

describe("security.password_credentials — migration history matches the Prisma model (Plan 1B-1)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
    .join("\n");

  it("every required column was created by some migration", () => {
    const actual = columnsEverAddedTo("security", "password_credentials", allSql);
    for (const column of [
      "id",
      "tenant_id",
      "identifier",
      "principal_external_id",
      "password_hash",
      "failed_attempts",
      "version",
      "created_at",
      "updated_at",
    ]) {
      expect(actual.has(column), `expected "security"."password_credentials"."${column}"`).toBe(
        true,
      );
    }
  });

  it("is RLS-forced and unique per (tenant, identifier)", () => {
    expect(allSql).toContain(
      'ALTER TABLE "security"."password_credentials" FORCE ROW LEVEL SECURITY;',
    );
    expect(allSql).toContain('CREATE POLICY tenant_isolation ON "security"."password_credentials"');
    expect(allSql).toContain('CREATE UNIQUE INDEX "password_credentials_tenant_id_identifier_key"');
  });
});

describe("security.password_reset_tokens — migration history matches the Prisma model (Plan 1C)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
    .join("\n");

  it("every required column was created by some migration", () => {
    const actual = columnsEverAddedTo("security", "password_reset_tokens", allSql);
    for (const column of [
      "id",
      "tenant_id",
      "token_hash",
      "identifier",
      "expires_at",
      "used_at",
      "created_at",
    ]) {
      expect(actual.has(column), `expected "security"."password_reset_tokens"."${column}"`).toBe(
        true,
      );
    }
  });

  it("is RLS-forced and unique per (tenant, token hash)", () => {
    expect(allSql).toContain(
      'ALTER TABLE "security"."password_reset_tokens" FORCE ROW LEVEL SECURITY;',
    );
    expect(allSql).toContain(
      'CREATE POLICY tenant_isolation ON "security"."password_reset_tokens"',
    );
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "password_reset_tokens_tenant_id_token_hash_key"',
    );
  });
});

describe("cart.cart_items and orders.order_items — variant lines (Plan 2A)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
    .join("\n");

  it("cart_items gained the nullable variant snapshot columns", () => {
    const actual = columnsEverAddedTo("cart", "cart_items", allSql);
    for (const column of ["variant_ref", "sku", "title", "variant_title"]) {
      expect(actual.has(column), `expected "cart"."cart_items"."${column}"`).toBe(true);
    }
  });

  it("order_items gained the nullable variant snapshot columns", () => {
    const actual = columnsEverAddedTo("orders", "order_items", allSql);
    for (const column of ["variant_ref", "sku", "variant_title"]) {
      expect(actual.has(column), `expected "orders"."order_items"."${column}"`).toBe(true);
    }
  });

  it("widens cart line uniqueness to (cart, product, variant) keeping legacy lines unique", () => {
    expect(allSql).toContain('DROP INDEX IF EXISTS "cart"."cart_items_cart_id_product_ref_key";');
    expect(allSql).toContain("NULLS NOT DISTINCT");
  });
});

describe("catalog.products and catalog.product_variants — product details (Plan 2C-1)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
    .join("\n");

  it("products gained description, product_type and tags", () => {
    const actual = columnsEverAddedTo("catalog", "products", allSql);
    for (const column of ["description", "product_type", "tags"]) {
      expect(actual.has(column), `expected "catalog"."products"."${column}"`).toBe(true);
    }
  });

  it("product_variants gained the Shopify variant attributes", () => {
    const actual = columnsEverAddedTo("catalog", "product_variants", allSql);
    for (const column of [
      "compare_at_amount_minor",
      "cost_amount_minor",
      "barcode",
      "weight_grams",
      "requires_shipping",
      "taxable",
    ]) {
      expect(actual.has(column), `expected "catalog"."product_variants"."${column}"`).toBe(true);
    }
  });
});

describe("inventory.inventory_items and catalog.product_variants — stock per variant (Plan 2B-1)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
    .join("\n");

  it("inventory_items gained variant_ref", () => {
    expect(columnsEverAddedTo("inventory", "inventory_items", allSql).has("variant_ref")).toBe(
      true,
    );
  });

  it("widens the stock key to (tenant, product, variant, warehouse), legacy rows still unique", () => {
    expect(allSql).toContain(
      'DROP INDEX IF EXISTS "inventory"."inventory_items_tenant_id_product_ref_warehouse_id_key";',
    );
    expect(allSql).toMatch(
      /inventory_items_tenant_id_product_ref_variant_ref_warehouse_id_key[\s\S]*NULLS NOT DISTINCT/,
    );
  });

  it("product_variants gained the two inventory switches", () => {
    const actual = columnsEverAddedTo("catalog", "product_variants", allSql);
    expect(actual.has("tracks_inventory")).toBe(true);
    expect(actual.has("inventory_policy")).toBe(true);
  });
});

describe("shipping.merchant_carrier_settings — migration history matches the Prisma model (Project 5)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
    .join("\n");

  it("every column was created by some migration", () => {
    const actual = columnsEverAddedTo("shipping", "merchant_carrier_settings", allSql);
    for (const column of [
      "tenant_id",
      "enabled_carriers",
      "carrier_settings",
      "version",
      "created_at",
      "updated_at",
    ]) {
      expect(
        actual.has(column),
        `expected "shipping"."merchant_carrier_settings"."${column}"`,
      ).toBe(true);
    }
  });

  it("is RLS-enabled and forced with the tenant_isolation policy (G-63)", () => {
    expect(allSql).toContain(
      'ALTER TABLE "shipping"."merchant_carrier_settings" ENABLE ROW LEVEL SECURITY;',
    );
    expect(allSql).toContain(
      'ALTER TABLE "shipping"."merchant_carrier_settings" FORCE ROW LEVEL SECURITY;',
    );
    expect(allSql).toContain(
      'CREATE POLICY tenant_isolation ON "shipping"."merchant_carrier_settings"',
    );
  });

  it("indexes shipments by (tenant, carrier, tracking number) for webhook lookups", () => {
    expect(allSql).toMatch(
      /CREATE INDEX "shipments_tenant_id_carrier_tracking_number_idx"\s+ON "shipping"\."shipments"\("tenant_id", "carrier", "tracking_number"\);/,
    );
  });
});
describe("identity customer segments (20261125000000)", () => {
  const migration = join(migrationsDir, "20261125000000_customer_segments", "migration.sql");

  it("defines segment columns, types, defaults, key and indexes", () => {
    const sql = readFileSync(migration, "utf-8");
    expect([...columnsEverAddedTo("identity", "customer_segments", sql)].sort()).toEqual([
      "conditions",
      "created_at",
      "created_by",
      "id",
      "name",
      "name_key",
      "tenant_id",
      "updated_at",
      "version",
    ]);
    for (const definition of [
      '"id" UUID NOT NULL',
      '"tenant_id" TEXT NOT NULL',
      '"name" TEXT NOT NULL',
      '"name_key" TEXT NOT NULL',
      '"conditions" JSONB NOT NULL',
      '"version" INTEGER NOT NULL DEFAULT 1',
      '"created_by" TEXT',
      '"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP',
      '"updated_at" TIMESTAMP(3) NOT NULL',
      'CONSTRAINT "customer_segments_pkey" PRIMARY KEY ("id")',
      'CREATE UNIQUE INDEX "customer_segments_tenant_id_name_key_key" ON "identity"."customer_segments"("tenant_id", "name_key");',
      'CREATE INDEX "customer_segments_tenant_id_created_at_idx" ON "identity"."customer_segments"("tenant_id", "created_at");',
    ])
      expect(sql).toContain(definition);
  });

  it("forces tenant isolation on segment reads and writes", () => {
    const sql = readFileSync(migration, "utf-8");
    expect(sql).toContain('ALTER TABLE "identity"."customer_segments" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "identity"."customer_segments" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain(
      'DROP POLICY IF EXISTS tenant_isolation ON "identity"."customer_segments";',
    );
    expect(sql).toContain(
      'CREATE POLICY tenant_isolation ON "identity"."customer_segments" FOR ALL',
    );
    expect(sql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
  });
});

describe("security staff invitations (20261126000000)", () => {
  const migration = join(migrationsDir, "20261126000000_staff_invitations", "migration.sql");

  it("defines invitation columns, types, defaults and key", () => {
    const sql = readFileSync(migration, "utf-8");
    expect([...columnsEverAddedTo("security", "staff_invitations", sql)].sort()).toEqual([
      "accepted_at",
      "created_at",
      "email",
      "expires_at",
      "id",
      "invited_by",
      "principal_external_id",
      "role_key",
      "status",
      "tenant_id",
      "token_hash",
      "updated_at",
      "version",
    ]);
    for (const definition of [
      '"id" UUID NOT NULL',
      '"tenant_id" TEXT NOT NULL',
      '"email" TEXT NOT NULL',
      '"principal_external_id" TEXT NOT NULL',
      '"role_key" TEXT NOT NULL',
      '"invited_by" TEXT NOT NULL',
      '"token_hash" TEXT NOT NULL',
      '"status" TEXT NOT NULL',
      '"expires_at" TIMESTAMP(3) NOT NULL',
      '"accepted_at" TIMESTAMP(3),',
      '"version" INTEGER NOT NULL DEFAULT 1',
      '"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP',
      '"updated_at" TIMESTAMP(3) NOT NULL',
      'CONSTRAINT "staff_invitations_pkey" PRIMARY KEY ("id")',
    ])
      expect(sql).toContain(definition);
  });

  it("constrains email normalisation, role key and status", () => {
    const sql = readFileSync(migration, "utf-8");
    expect(sql).toContain(
      `CONSTRAINT "staff_invitations_email_normalized" CHECK ("email" = lower(btrim("email")) AND "email" <> '')`,
    );
    expect(sql).toContain(
      `CONSTRAINT "staff_invitations_role_key_check" CHECK ("role_key" IN ('admin','operator','viewer'))`,
    );
    expect(sql).toContain(
      `CONSTRAINT "staff_invitations_status_check" CHECK ("status" IN ('pending','accepted','revoked'))`,
    );
  });

  it("allows one pending invitation per email, a unique token hash and a status index", () => {
    const sql = readFileSync(migration, "utf-8");
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "staff_invitations_one_pending_per_email" ON "security"."staff_invitations"("tenant_id", "email") WHERE "status" = 'pending';`,
    );
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "staff_invitations_token_hash_key" ON "security"."staff_invitations"("token_hash");',
    );
    expect(sql).toContain(
      'CREATE INDEX "staff_invitations_tenant_id_status_idx" ON "security"."staff_invitations"("tenant_id", "status");',
    );
  });

  it("forces tenant isolation on invitation reads and writes", () => {
    const sql = readFileSync(migration, "utf-8");
    expect(sql).toContain('ALTER TABLE "security"."staff_invitations" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "security"."staff_invitations" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain(
      'DROP POLICY IF EXISTS tenant_isolation ON "security"."staff_invitations";',
    );
    expect(sql).toContain(
      'CREATE POLICY tenant_isolation ON "security"."staff_invitations" FOR ALL',
    );
    expect(sql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
  });

  it("is purely additive", () => {
    const sql = readFileSync(migration, "utf-8");
    expect(sql).not.toMatch(/\b(DROP TABLE|DROP COLUMN|ALTER COLUMN|TRUNCATE|DELETE FROM)\b/i);
  });
});

describe("identity customer profile and tags (20261124000000)", () => {
  const migration = join(migrationsDir, "20261124000000_customer_profile_tags", "migration.sql");

  it("adds nullable customer profile columns and constrains language", () => {
    const sql = readFileSync(migration, "utf-8");
    for (const column of ["phone", "language", "note"]) {
      expect(sql).toContain(`ALTER TABLE "identity"."customers" ADD COLUMN "${column}" TEXT;`);
    }
    expect(sql).toContain(`CHECK ("language" IS NULL OR "language" IN ('en','ar'))`);
  });

  it("defines customer tags with types, defaults, key, tenant index and cascading foreign key", () => {
    const sql = readFileSync(migration, "utf-8");
    expect([...columnsEverAddedTo("identity", "customer_tags", sql)].sort()).toEqual([
      "created_at",
      "customer_id",
      "tag",
      "tag_key",
      "tenant_id",
    ]);
    for (const definition of [
      '"tenant_id" TEXT NOT NULL',
      '"customer_id" UUID NOT NULL',
      '"tag" TEXT NOT NULL',
      '"tag_key" TEXT NOT NULL',
      '"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP',
      'CONSTRAINT "customer_tags_pkey" PRIMARY KEY ("customer_id", "tag_key")',
      'CREATE INDEX "customer_tags_tenant_id_tag_key_idx" ON "identity"."customer_tags"("tenant_id", "tag_key");',
      'FOREIGN KEY ("customer_id") REFERENCES "identity"."customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;',
    ])
      expect(sql).toContain(definition);
  });

  it("forces tenant isolation on customer tags for reads and writes", () => {
    const sql = readFileSync(migration, "utf-8");
    expect(sql).toContain('ALTER TABLE "identity"."customer_tags" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "identity"."customer_tags" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE POLICY tenant_isolation ON "identity"."customer_tags" FOR ALL');
    expect(sql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
  });
});

describe("orders schema — order archive (order operations Part 1)", () => {
  it("a migration adds orders.orders.archived_at", () => {
    const sql = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => readFileSync(join(migrationsDir, entry.name, "migration.sql"), "utf-8"))
      .join("\n");
    expect(columnsEverAddedTo("orders", "orders", sql).has("archived_at")).toBe(true);
  });
});

describe("orders schema — notes, tags and timeline (order operations Part 2)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n");

  it("a migration adds orders.orders.note", () => {
    expect(columnsEverAddedTo("orders", "orders", allSql).has("note")).toBe(true);
  });

  it("order_tags has the model's columns, its (order, tag_key) key, the tenant tag index and the FK", () => {
    expect([...columnsEverAddedTo("orders", "order_tags", allSql)].sort()).toEqual([
      "created_at",
      "order_id",
      "tag",
      "tag_key",
      "tenant_id",
    ]);
    expect(allSql).toContain('CONSTRAINT "order_tags_pkey" PRIMARY KEY ("order_id", "tag_key")');
    expect(allSql).toContain(
      'CREATE INDEX "order_tags_tenant_id_tag_key_idx" ON "orders"."order_tags"("tenant_id", "tag_key");',
    );
    expect(allSql).toContain(
      'ADD CONSTRAINT "order_tags_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"."orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;',
    );
  });

  it("order_timeline_entries has the model's columns and accepts exactly the seven kinds", () => {
    expect([...columnsEverAddedTo("orders", "order_timeline_entries", allSql)].sort()).toEqual([
      "author_name",
      "author_ref",
      "body",
      "created_at",
      "data",
      "deleted_at",
      "edited_at",
      "id",
      "kind",
      "order_id",
      "tenant_id",
    ]);
    expect(allSql).toContain(
      `CHECK ("kind" IN ('comment','archived','unarchived','note_changed','tags_added','tags_removed','created_from_draft'))`,
    );
    expect(allSql).toContain(
      'CREATE INDEX "order_timeline_entries_order_id_created_at_idx" ON "orders"."order_timeline_entries"("order_id", "created_at");',
    );
  });

  it.each(["order_tags", "order_timeline_entries"])(
    "%s is RLS-forced with the tenant_isolation policy",
    (table) => {
      expect(allSql).toContain(`ALTER TABLE "orders"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(allSql).toContain(`ALTER TABLE "orders"."${table}" FORCE ROW LEVEL SECURITY;`);
      expect(allSql).toContain(`DROP POLICY IF EXISTS tenant_isolation ON "orders"."${table}";`);
      expect(allSql).toContain(`CREATE POLICY tenant_isolation ON "orders"."${table}" FOR ALL`);
    },
  );
});

describe("checkout schema — recovery links (order operations Part 3)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n");

  it("checkout_sessions gains the two recovery columns and the abandoned-list index", () => {
    const columns = columnsEverAddedTo("checkout", "checkout_sessions", allSql);
    expect(columns.has("recovered_from_ref")).toBe(true);
    expect(columns.has("recovered_order_ref")).toBe(true);
    expect(allSql).toContain(
      'CREATE INDEX "checkout_sessions_tenant_id_state_updated_at_idx" ON "checkout"."checkout_sessions"("tenant_id", "state", "updated_at");',
    );
  });

  it("checkout_links has the model's columns, a unique token hash, the session index and both checks", () => {
    expect([...columnsEverAddedTo("checkout", "checkout_links", allSql)].sort()).toEqual([
      "checkout_session_id",
      "claim_count",
      "created_at",
      "created_by",
      "draft_order_ref",
      "expires_at",
      "id",
      "last_claimed_at",
      "purpose",
      "result_checkout_ref",
      "revoked_at",
      "tenant_id",
      "token_hash",
    ]);
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "checkout_links_token_hash_key" ON "checkout"."checkout_links"("token_hash");',
    );
    expect(allSql).toContain(
      'CREATE INDEX "checkout_links_tenant_id_checkout_session_id_idx" ON "checkout"."checkout_links"("tenant_id", "checkout_session_id");',
    );
    expect(allSql).toContain(
      `CONSTRAINT "checkout_links_purpose_check" CHECK ("purpose" IN ('recovery','invoice'))`,
    );
    expect(allSql).toContain(`("purpose" = 'recovery' AND "checkout_session_id" IS NOT NULL) OR`);
    expect(allSql).toContain(`("purpose" = 'invoice'  AND "draft_order_ref" IS NOT NULL))`);
  });

  it("checkout_links is RLS-forced with the tenant_isolation policy", () => {
    expect(allSql).toContain('ALTER TABLE "checkout"."checkout_links" ENABLE ROW LEVEL SECURITY;');
    expect(allSql).toContain('ALTER TABLE "checkout"."checkout_links" FORCE ROW LEVEL SECURITY;');
    expect(allSql).toContain(
      'DROP POLICY IF EXISTS tenant_isolation ON "checkout"."checkout_links";',
    );
    expect(allSql).toContain(
      'CREATE POLICY tenant_isolation ON "checkout"."checkout_links" FOR ALL',
    );
  });
});

describe("orders and checkout schema — draft orders (order operations Part 4)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n");

  it("draft_orders has the model's columns, the per-shop number key, the status index and the check", () => {
    expect([...columnsEverAddedTo("orders", "draft_orders", allSql)].sort()).toEqual([
      "billing_address",
      "checkout_ref",
      "checkout_version",
      "completed_at",
      "contact_email",
      "contact_phone",
      "created_at",
      "created_by",
      "currency",
      "customer_ref",
      "deleted_at",
      "discount",
      "draft_number",
      "id",
      "invoice_sent_at",
      "lines",
      "note",
      "order_ref",
      "shipping",
      "shipping_address",
      "status",
      "tags",
      "tenant_id",
      "updated_at",
      "version",
    ]);
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "draft_orders_tenant_id_draft_number_key" ON "orders"."draft_orders"("tenant_id", "draft_number");',
    );
    expect(allSql).toContain(
      'CREATE INDEX "draft_orders_tenant_id_status_idx" ON "orders"."draft_orders"("tenant_id", "status");',
    );
    expect(allSql).toContain(
      `CONSTRAINT "draft_orders_status_check" CHECK ("status" IN ('open','invoice_sent','completed'))`,
    );
  });

  it("draft_orders is RLS-forced with the tenant_isolation policy", () => {
    expect(allSql).toContain('ALTER TABLE "orders"."draft_orders" ENABLE ROW LEVEL SECURITY;');
    expect(allSql).toContain('ALTER TABLE "orders"."draft_orders" FORCE ROW LEVEL SECURITY;');
    expect(allSql).toContain('DROP POLICY IF EXISTS tenant_isolation ON "orders"."draft_orders";');
    expect(allSql).toContain('CREATE POLICY tenant_isolation ON "orders"."draft_orders" FOR ALL');
  });

  it("the counter gains last_draft_number, sessions gain draft_terms, links get the draft index", () => {
    expect(
      columnsEverAddedTo("orders", "order_number_counters", allSql).has("last_draft_number"),
    ).toBe(true);
    expect(columnsEverAddedTo("checkout", "checkout_sessions", allSql).has("draft_terms")).toBe(
      true,
    );
    expect(allSql).toContain(
      'CREATE INDEX "checkout_links_tenant_id_draft_order_ref_idx" ON "checkout"."checkout_links"("tenant_id", "draft_order_ref");',
    );
  });
});

describe("online_store — migration history matches the Prisma models (Project 4 Part 1)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n");

  const tables: Record<string, readonly string[]> = {
    storefront_preferences: [
      "tenant_id",
      "home_title",
      "home_meta_description",
      "share_image_ref",
      "default_locale",
      "version",
      "updated_at",
    ],
    storefront_access: [
      "tenant_id",
      "locked",
      "password_hash",
      "password_updated_at",
      "message",
      "access_version",
      "version",
      "updated_at",
    ],
    storefront_themes: [
      "tenant_id",
      "draft",
      "draft_revision",
      "draft_saved_at",
      "published",
      "published_draft_revision",
      "release_number",
      "published_at",
      "published_by",
      "version",
      "created_at",
      "updated_at",
    ],
    storefront_theme_releases: [
      "id",
      "tenant_id",
      "release_number",
      "document",
      "published_at",
      "published_by",
    ],
    preview_tokens: ["id", "tenant_id", "token_hash", "expires_at", "created_by", "created_at"],
  };

  it("creates the schema before its tables", () => {
    expect(allSql).toContain('CREATE SCHEMA IF NOT EXISTS "online_store";');
  });

  for (const [table, columns] of Object.entries(tables)) {
    it(`${table} has exactly the model's columns`, () => {
      expect([...columnsEverAddedTo("online_store", table, allSql)].sort()).toEqual(
        [...columns].sort(),
      );
    });

    it(`${table} is RLS-forced with the tenant_isolation policy`, () => {
      expect(allSql).toContain(`ALTER TABLE "online_store"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(allSql).toContain(`ALTER TABLE "online_store"."${table}" FORCE ROW LEVEL SECURITY;`);
      expect(allSql).toContain(
        `DROP POLICY IF EXISTS tenant_isolation ON "online_store"."${table}";`,
      );
      // The whole policy, predicate included: a wrong USING or WITH CHECK must not pass.
      expect(allSql.replace(/\r\n/g, "\n")).toContain(
        `CREATE POLICY tenant_isolation ON "online_store"."${table}" FOR ALL\n` +
          `  USING (tenant_id = current_setting('app.tenant_id', true))\n` +
          `  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));`,
      );
    });
  }

  it("has the checks and indexes the spec names", () => {
    expect(allSql).toContain(
      `CONSTRAINT "storefront_preferences_default_locale_check" CHECK ("default_locale" IN ('ar', 'en'))`,
    );
    expect(allSql).toContain(
      `CONSTRAINT "storefront_access_locked_needs_password_check" CHECK (NOT "locked" OR "password_hash" IS NOT NULL)`,
    );
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "storefront_theme_releases_tenant_id_release_number_key" ON "online_store"."storefront_theme_releases" ("tenant_id", "release_number");',
    );
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "preview_tokens_token_hash_key" ON "online_store"."preview_tokens" ("token_hash");',
    );
    expect(allSql).toContain(
      'CREATE INDEX "preview_tokens_tenant_id_expires_at_idx" ON "online_store"."preview_tokens" ("tenant_id", "expires_at");',
    );
  });

  it("is registered in the datasource schemas list", () => {
    const main = readFileSync(join(migrationsDir, "..", "main.prisma"), "utf-8");
    expect(main).toMatch(/schemas\s*=\s*\[[^\]]*"online_store"/);
  });
});

describe("online_store content — menus, policies and page bodies (Project 4 Part 2)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n");
  const normalized = allSql.replace(/\r\n/g, "\n");

  const tables: Record<string, readonly string[]> = {
    menus: ["id", "tenant_id", "handle", "title", "items", "version", "created_at", "updated_at"],
    policies: ["tenant_id", "type", "body", "updated_by", "version", "updated_at"],
  };

  for (const [table, columns] of Object.entries(tables)) {
    it(`${table} has exactly the model's columns`, () => {
      expect([...columnsEverAddedTo("online_store", table, allSql)].sort()).toEqual(
        [...columns].sort(),
      );
    });
    it(`${table} is RLS-forced with the tenant_isolation policy`, () => {
      expect(allSql).toContain(`ALTER TABLE "online_store"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(allSql).toContain(`ALTER TABLE "online_store"."${table}" FORCE ROW LEVEL SECURITY;`);
      expect(normalized).toContain(
        `CREATE POLICY tenant_isolation ON "online_store"."${table}" FOR ALL\n` +
          `  USING (tenant_id = current_setting('app.tenant_id', true))\n` +
          `  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));`,
      );
    });
  }

  it("has the checks and indexes the spec names", () => {
    expect(allSql).toContain(
      `CONSTRAINT "menus_handle_format_check" CHECK ("handle" ~ '^[a-z0-9]+(-[a-z0-9]+)*$')`,
    );
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "menus_tenant_id_handle_key" ON "online_store"."menus" ("tenant_id", "handle");',
    );
    expect(allSql).toContain(
      `CONSTRAINT "policies_type_check" CHECK ("type" IN ('refund', 'shipping', 'privacy', 'terms', 'contact'))`,
    );
    expect(allSql).toContain(
      'CREATE INDEX "pages_tenant_id_status_idx" ON "pages"."pages" ("tenant_id", "status");',
    );
  });

  it("pages.pages gains the four content columns and keeps an explicit tenant policy", () => {
    const columns = columnsEverAddedTo("pages", "pages", allSql);
    for (const column of ["title", "body", "meta_description", "published_at"]) {
      expect(columns.has(column), column).toBe(true);
    }
    expect(normalized).toContain(
      `CREATE POLICY tenant_isolation ON "pages"."pages" FOR ALL\n` +
        `  USING (tenant_id = current_setting('app.tenant_id', true))\n` +
        `  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));`,
    );
  });
});

describe("online_store content — column types, defaults and keys (Project 4 Part 2)", () => {
  const sql = readFileSync(
    join(migrationsDir, "20261027010000_online_store_content", "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const squash = (text: string) => text.replace(/[ \t]+/g, " ");
  const normalized = squash(sql);

  const lines = [
    '"id" UUID NOT NULL,',
    '"tenant_id" TEXT NOT NULL,',
    '"handle" TEXT NOT NULL,',
    '"title" TEXT NOT NULL,',
    `"items" JSONB NOT NULL DEFAULT '[]',`,
    '"version" INTEGER NOT NULL DEFAULT 0,',
    '"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,',
    '"updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,',
    'CONSTRAINT "menus_pkey" PRIMARY KEY ("id"),',
    '"type" TEXT NOT NULL,',
    `"body" JSONB NOT NULL DEFAULT '{}',`,
    '"updated_by" TEXT,',
    'CONSTRAINT "policies_pkey" PRIMARY KEY ("tenant_id", "type"),',
    `ALTER TABLE "pages"."pages" ADD COLUMN "title" JSONB NOT NULL DEFAULT '{}';`,
    `ALTER TABLE "pages"."pages" ADD COLUMN "body" JSONB NOT NULL DEFAULT '{}';`,
    `ALTER TABLE "pages"."pages" ADD COLUMN "meta_description" JSONB NOT NULL DEFAULT '{}';`,
    'ALTER TABLE "pages"."pages" ADD COLUMN "published_at" TIMESTAMP(3);',
  ];
  for (const line of lines) {
    it(`declares ${line}`, () => {
      expect(normalized).toContain(line);
    });
  }
});

describe("security mfa last used step (20261127000000)", () => {
  const migration = join(migrationsDir, "20261127000000_mfa_last_used_step", "migration.sql");
  const readSql = () => readFileSync(migration, "utf-8").replace(/\r\n/g, "\n");

  it("adds exactly one column to security.mfa_enrollments", () => {
    expect([...columnsEverAddedTo("security", "mfa_enrollments", readSql())]).toEqual([
      "last_used_step",
    ]);
  });

  it("adds last_used_step as a nullable INTEGER with no default", () => {
    const statement =
      /ALTER TABLE "security"\."mfa_enrollments" ADD COLUMN "last_used_step"([^;]*);/.exec(
        readSql(),
      );
    expect(statement).not.toBeNull();
    expect(statement![1]!.trim()).toBe("INTEGER");
  });

  it("is purely additive", () => {
    const sql = readSql()
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\bDROP\b|\bUPDATE\b|\bDELETE\b|\bNOT NULL\b|\bDEFAULT\b/);
  });

  it("matches the Prisma model field", () => {
    const schema = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "security.prisma"),
      "utf-8",
    );
    expect(schema).toMatch(/lastUsedStep\s+Int\?\s+@map\("last_used_step"\)/);
  });
});

describe("checkout settings (20261128000000)", () => {
  const migration = join(migrationsDir, "20261128000000_checkout_settings", "migration.sql");
  const readSql = () => readFileSync(migration, "utf-8").replace(/\r\n/g, "\n");
  const code = () =>
    readSql()
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

  it("creates checkout.checkout_settings with exactly the planned columns", () => {
    expect([...columnsEverAddedTo("checkout", "checkout_settings", readSql())].sort()).toEqual([
      "accounts_mode",
      "cart_line_limit",
      "line2_mode",
      "marketing_email_prompt",
      "name_mode",
      "phone_mode",
      "require_login",
      "show_account_link",
      "tenant_id",
      "updated_at",
      "version",
    ]);
  });

  it("types every column and gives it today's behaviour as its default", () => {
    const sql = readSql();
    for (const definition of [
      '"tenant_id" TEXT NOT NULL PRIMARY KEY',
      `"name_mode" TEXT NOT NULL DEFAULT 'required' CHECK ("name_mode" IN ('required','optional'))`,
      `"phone_mode" TEXT NOT NULL DEFAULT 'required' CHECK ("phone_mode" IN ('required','optional'))`,
      `"line2_mode" TEXT NOT NULL DEFAULT 'optional' CHECK ("line2_mode" IN ('hidden','optional','required'))`,
      `"marketing_email_prompt" TEXT NOT NULL DEFAULT 'hidden' CHECK ("marketing_email_prompt" IN ('hidden','show','preselect'))`,
      '"cart_line_limit" INTEGER CHECK ("cart_line_limit" IS NULL OR "cart_line_limit" BETWEEN 1 AND 999)',
      '"require_login" BOOLEAN NOT NULL DEFAULT false',
      `"accounts_mode" TEXT NOT NULL DEFAULT 'optional' CHECK ("accounts_mode" IN ('optional','disabled'))`,
      '"show_account_link" BOOLEAN NOT NULL DEFAULT true',
      '"version" INTEGER NOT NULL DEFAULT 1',
      '"updated_at" TIMESTAMP(3) NOT NULL',
    ])
      expect(sql).toContain(definition);
  });

  it("refuses require_login while accounts are disabled", () => {
    expect(readSql()).toContain(
      `CONSTRAINT "checkout_settings_login_needs_accounts" CHECK (NOT ("require_login" AND "accounts_mode" = 'disabled'))`,
    );
  });

  it("forces tenant isolation on checkout settings for reads and writes", () => {
    const sql = readSql();
    expect(sql).toContain('ALTER TABLE "checkout"."checkout_settings" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "checkout"."checkout_settings" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain(
      'CREATE POLICY tenant_isolation ON "checkout"."checkout_settings" FOR ALL',
    );
    expect(sql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
  });

  it("adds the nullable marketing_opt_in column to checkout_sessions with no default", () => {
    expect([...columnsEverAddedTo("checkout", "checkout_sessions", readSql())]).toEqual([
      "marketing_opt_in",
    ]);
    const statement =
      /ALTER TABLE "checkout"\."checkout_sessions" ADD COLUMN "marketing_opt_in"([^;]*);/.exec(
        readSql(),
      );
    expect(statement).not.toBeNull();
    expect(statement![1]!.trim()).toBe("BOOLEAN");
  });

  it("adds the nullable source column to identity.consent_records (who made the choice), nothing else", () => {
    expect([...columnsEverAddedTo("identity", "consent_records", readSql())]).toEqual(["source"]);
    const statement = /ALTER TABLE "identity"\."consent_records" ADD COLUMN "source"([^;]*);/.exec(
      readSql(),
    );
    expect(statement).not.toBeNull();
    expect(statement![1]!.trim()).toBe("TEXT");
    const identity = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "identity.prisma"),
      "utf-8",
    );
    const model = /model ConsentRecord \{([\s\S]*?)\n\}/.exec(identity)?.[1] ?? "";
    expect(model).toMatch(/source\s+String\?/);
  });

  it("is purely additive", () => {
    expect(code()).not.toMatch(/\bDROP TABLE\b|\bDROP COLUMN\b|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b/);
    expect(code()).not.toMatch(/ALTER COLUMN/);
  });

  it("matches the Prisma models", () => {
    const schema = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "checkout.prisma"),
      "utf-8",
    );
    const model = /model CheckoutSettings \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
    for (const field of [
      /tenantId\s+String\s+@id\s+@map\("tenant_id"\)/,
      /nameMode\s+String\s+@default\("required"\)\s+@map\("name_mode"\)/,
      /phoneMode\s+String\s+@default\("required"\)\s+@map\("phone_mode"\)/,
      /line2Mode\s+String\s+@default\("optional"\)\s+@map\("line2_mode"\)/,
      /marketingEmailPrompt\s+String\s+@default\("hidden"\)\s+@map\("marketing_email_prompt"\)/,
      /cartLineLimit\s+Int\?\s+@map\("cart_line_limit"\)/,
      /requireLogin\s+Boolean\s+@default\(false\)\s+@map\("require_login"\)/,
      /accountsMode\s+String\s+@default\("optional"\)\s+@map\("accounts_mode"\)/,
      /showAccountLink\s+Boolean\s+@default\(true\)\s+@map\("show_account_link"\)/,
      /version\s+Int\s+@default\(1\)/,
      /updatedAt\s+DateTime\s+@updatedAt\s+@map\("updated_at"\)/,
      /@@map\("checkout_settings"\)/,
      /@@schema\("checkout"\)/,
    ])
      expect(model).toMatch(field);
    expect(schema).toMatch(/marketingOptIn\s+Boolean\?\s+@map\("marketing_opt_in"\)/);
  });
});

describe("notification settings (20261129000000)", () => {
  const migration = join(migrationsDir, "20261129000000_notification_settings", "migration.sql");
  const readSql = () => readFileSync(migration, "utf-8").replace(/\r\n/g, "\n");
  const code = () =>
    readSql()
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
  const schema = () =>
    readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "notifications.prisma"),
      "utf-8",
    );

  it("creates the three notifications tables with exactly the planned columns", () => {
    const sql = readSql();
    expect([...columnsEverAddedTo("notifications", "notification_settings", sql)].sort()).toEqual([
      "disabled_templates",
      "sender_email",
      "staff_recipients",
      "tenant_id",
      "updated_at",
      "version",
    ]);
    expect(
      [...columnsEverAddedTo("notifications", "notification_template_overrides", sql)].sort(),
    ).toEqual(["body", "key", "locale", "subject", "tenant_id", "updated_at"]);
    expect([...columnsEverAddedTo("notifications", "sender_domains", sql)].sort()).toEqual([
      "domain",
      "provider_domain_id",
      "records",
      "status",
      "tenant_id",
      "updated_at",
      "verified_at",
    ]);
  });

  it("types every column as planned", () => {
    const sql = readSql();
    for (const definition of [
      '"tenant_id" TEXT NOT NULL PRIMARY KEY',
      '"sender_email" TEXT,',
      `"staff_recipients" JSONB NOT NULL DEFAULT '[]'`,
      `"disabled_templates" TEXT[] NOT NULL DEFAULT '{}'`,
      '"version" INTEGER NOT NULL DEFAULT 1',
      '"updated_at" TIMESTAMP(3) NOT NULL',
      `"locale" TEXT NOT NULL CHECK ("locale" IN ('en','ar'))`,
      '"subject" TEXT NOT NULL',
      '"body" TEXT NOT NULL',
      'PRIMARY KEY ("tenant_id","key","locale")',
      '"provider_domain_id" TEXT NOT NULL',
      '"records" JSONB NOT NULL',
      '"verified_at" TIMESTAMP(3),',
      'PRIMARY KEY ("tenant_id","domain")',
    ])
      expect(sql).toContain(definition);
  });

  it("forces tenant isolation on every new table for reads and writes", () => {
    const sql = readSql();
    for (const table of [
      "notification_settings",
      "notification_template_overrides",
      "sender_domains",
    ]) {
      expect(sql).toContain(`ALTER TABLE "notifications"."${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE "notifications"."${table}" FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`CREATE POLICY tenant_isolation ON "notifications"."${table}" FOR ALL`);
    }
    expect(
      sql.match(/USING \(tenant_id = current_setting\('app\.tenant_id', true\)\)/g),
    ).toHaveLength(3);
    expect(
      sql.match(/WITH CHECK \(tenant_id = current_setting\('app\.tenant_id', true\)\)/g),
    ).toHaveLength(3);
  });

  it("allows one verified owner per domain (partial unique index, SQL only)", () => {
    const sql = readSql();
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "sender_domains_verified_domain_key" ON "notifications"."sender_domains" ("domain") WHERE "status" = 'verified';`,
    );
  });

  it("is purely additive", () => {
    expect(code()).not.toMatch(/\bDROP TABLE\b|\bDROP COLUMN\b|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b/);
    expect(code()).not.toMatch(/ALTER COLUMN/);
    expect(code()).not.toMatch(/ALTER TABLE "(?!notifications")/);
  });

  it("sorts after the checkout settings migration", () => {
    const names = readdirSync(migrationsDir)
      .filter((name) => /^\d{14}_/.test(name))
      .sort();
    expect(names.indexOf("20261129000000_notification_settings")).toBeGreaterThan(
      names.indexOf("20261128000000_checkout_settings"),
    );
  });

  it("matches the Prisma models", () => {
    const text = schema();
    const settings = /model NotificationSettings \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    for (const field of [
      /tenantId\s+String\s+@id\s+@map\("tenant_id"\)/,
      /senderEmail\s+String\?\s+@map\("sender_email"\)/,
      /staffRecipients\s+Json\s+@default\("\[\]"\)\s+@map\("staff_recipients"\)/,
      /disabledTemplates\s+String\[\]\s+@default\(\[\]\)\s+@map\("disabled_templates"\)/,
      /version\s+Int\s+@default\(1\)/,
      /updatedAt\s+DateTime\s+@updatedAt\s+@map\("updated_at"\)/,
      /@@map\("notification_settings"\)/,
      /@@schema\("notifications"\)/,
    ])
      expect(settings).toMatch(field);
    const overrides = /model NotificationTemplateOverride \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    for (const field of [
      /tenantId\s+String\s+@map\("tenant_id"\)/,
      /locale\s+String/,
      /subject\s+String/,
      /body\s+String/,
      /@@id\(\[tenantId, key, locale\]\)/,
      /@@map\("notification_template_overrides"\)/,
    ])
      expect(overrides).toMatch(field);
    // sender_domains is dropped by 20261130000000 (D50): the model is gone.
    expect(text).not.toMatch(/model SenderDomain\b/);
  });
});

describe("store email connections (20261130000000)", () => {
  const migration = join(migrationsDir, "20261130000000_store_email_connections", "migration.sql");
  const readSql = () => readFileSync(migration, "utf-8").replace(/\r\n/g, "\n");
  const code = () =>
    readSql()
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
  const schema = () =>
    readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "notifications.prisma"),
      "utf-8",
    );

  it("creates notifications.email_connections with exactly the planned columns", () => {
    expect([...columnsEverAddedTo("notifications", "email_connections", readSql())].sort()).toEqual(
      [
        "enabled",
        "from_email",
        "kind",
        "last_error",
        "last_error_at",
        "sealed_credentials",
        "secret_last4",
        "status",
        "tenant_id",
        "updated_at",
        "verified_at",
        "version",
      ],
    );
  });

  it("types and constrains every column as planned", () => {
    const sql = readSql();
    for (const definition of [
      '"tenant_id" TEXT NOT NULL PRIMARY KEY',
      `"kind" TEXT NOT NULL CHECK ("kind" IN ('resend'))`,
      '"from_email" TEXT NOT NULL',
      '"sealed_credentials" TEXT NOT NULL',
      '"secret_last4" TEXT NOT NULL',
      '"enabled" BOOLEAN NOT NULL DEFAULT true',
      `"status" TEXT NOT NULL CHECK ("status" IN ('connected','failed'))`,
      '"last_error" TEXT,',
      '"last_error_at" TIMESTAMP(3),',
      '"verified_at" TIMESTAMP(3),',
      '"version" INTEGER NOT NULL DEFAULT 1',
      '"updated_at" TIMESTAMP(3) NOT NULL',
    ])
      expect(sql).toContain(definition);
  });

  it("forces tenant isolation for reads and writes", () => {
    const sql = readSql();
    const table = '"notifications"."email_connections"';
    expect(sql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    expect(sql).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
    expect(sql).toContain(`CREATE POLICY tenant_isolation ON ${table} FOR ALL`);
    expect(
      sql.match(/USING \(tenant_id = current_setting\('app\.tenant_id', true\)\)/g),
    ).toHaveLength(1);
    expect(
      sql.match(/WITH CHECK \(tenant_id = current_setting\('app\.tenant_id', true\)\)/g),
    ).toHaveLength(1);
  });

  it("drops only the empty sender_domains table and is otherwise additive", () => {
    const sql = code();
    expect(sql.match(/\bDROP TABLE\b[^;]*;/g)).toEqual([
      'DROP TABLE IF EXISTS "notifications"."sender_domains";',
    ]);
    expect(sql).not.toMatch(/\bDROP COLUMN\b|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b|ALTER COLUMN/);
    expect(sql).not.toMatch(/ALTER TABLE (?!"notifications"\."email_connections")/);
  });

  it("has no column for a key reference or a plain key", () => {
    const columns = [...columnsEverAddedTo("notifications", "email_connections", readSql())];
    expect(columns.filter((name) => /kek|api_key|secret_key|password/.test(name))).toEqual([]);
  });

  it("sorts after the notification settings migration", () => {
    const names = readdirSync(migrationsDir)
      .filter((name) => /^\d{14}_/.test(name))
      .sort();
    expect(names.indexOf("20261130000000_store_email_connections")).toBeGreaterThan(
      names.indexOf("20261129000000_notification_settings"),
    );
  });

  it("matches the Prisma model and no sender domain model remains", () => {
    const text = schema();
    const model = /model EmailConnection \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    for (const field of [
      /tenantId\s+String\s+@id\s+@map\("tenant_id"\)/,
      /kind\s+String/,
      /fromEmail\s+String\s+@map\("from_email"\)/,
      /sealedCredentials\s+String\s+@map\("sealed_credentials"\)/,
      /secretLast4\s+String\s+@map\("secret_last4"\)/,
      /enabled\s+Boolean\s+@default\(true\)/,
      /status\s+String/,
      /lastError\s+String\?\s+@map\("last_error"\)/,
      /lastErrorAt\s+DateTime\?\s+@map\("last_error_at"\)/,
      /verifiedAt\s+DateTime\?\s+@map\("verified_at"\)/,
      /version\s+Int\s+@default\(1\)/,
      /updatedAt\s+DateTime\s+@updatedAt\s+@map\("updated_at"\)/,
      /@@map\("email_connections"\)/,
      /@@schema\("notifications"\)/,
    ])
      expect(model).toMatch(field);
    expect(text).not.toMatch(/model SenderDomain\b/);
    expect(text).not.toMatch(/sender_domains/);
  });
});

describe("email connection SMTP kind (20261201000000)", () => {
  const name = "20261201000000_email_connection_smtp";
  const migration = join(migrationsDir, name, "migration.sql");
  const readSql = () => readFileSync(migration, "utf-8").replace(/\r\n/g, "\n");
  const code = () =>
    readSql()
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

  it("widens only the kind CHECK, by dropping and re-adding the one named constraint", () => {
    const sql = code();
    expect(sql).toContain(
      'ALTER TABLE "notifications"."email_connections"\n  DROP CONSTRAINT IF EXISTS "email_connections_kind_check";',
    );
    expect(sql).toContain(
      `ADD CONSTRAINT "email_connections_kind_check" CHECK ("kind" IN ('resend','smtp'));`,
    );
    expect(sql.match(/\bALTER TABLE\b/g)).toHaveLength(2);
    expect(sql).not.toMatch(
      /\bCREATE\b|\bDROP TABLE\b|\bDROP COLUMN\b|\bADD COLUMN\b|\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b|ALTER COLUMN|POLICY/,
    );
    expect(sql).not.toMatch(/ALTER TABLE (?!"notifications"\."email_connections")/);
  });

  it("adds no column: the mailbox details live in the sealed blob", () => {
    expect(readSql()).not.toMatch(/ADD COLUMN/i);
    const columns = [...columnsEverAddedTo("notifications", "email_connections", readSql())];
    expect(columns).toEqual([]);
  });

  it("sorts after the store email connections migration", () => {
    const names = readdirSync(migrationsDir)
      .filter((entry) => /^\d{14}_/.test(entry))
      .sort();
    expect(names.indexOf(name)).toBeGreaterThan(
      names.indexOf("20261130000000_store_email_connections"),
    );
  });

  it("the Prisma model keeps `kind` a plain string (the CHECK is the rule)", () => {
    const text = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "notifications.prisma"),
      "utf-8",
    );
    const model = /model EmailConnection \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
    expect(model).toMatch(/kind\s+String/);
  });
});

describe("leads.leads — migration history matches the Prisma model (Lead Site Part C)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n")
    .replace(/\r\n/g, "\n");
  const model = /model Lead \{([\s\S]*?)\n\}/.exec(
    readFileSync(join(migrationsDir, "..", "leads.prisma"), "utf-8").replace(/\r\n/g, "\n"),
  )?.[1];

  // The columns come from the model itself (`@map` or the field name), so adding a field to the
  // model without a migration column fails here.
  const modelColumns = (model ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//") && !line.startsWith("@@"))
    .map((line) => /@map\("(\w+)"\)/.exec(line)?.[1] ?? /^(\w+)\s/.exec(line)?.[1] ?? "");

  it("reads the model's columns", () => {
    expect(modelColumns).toHaveLength(18);
    expect(modelColumns).toContain("submission_key");
    expect(modelColumns).not.toContain("");
  });

  it("creates the schema before its table", () => {
    expect(allSql).toContain('CREATE SCHEMA IF NOT EXISTS "leads";');
  });

  it("leads has exactly the model's columns", () => {
    expect([...columnsEverAddedTo("leads", "leads", allSql)].sort()).toEqual(
      [...modelColumns].sort(),
    );
  });

  it("leads is RLS-forced with the exact tenant_isolation predicate", () => {
    expect(allSql).toContain('ALTER TABLE "leads"."leads" ENABLE ROW LEVEL SECURITY;');
    expect(allSql).toContain('ALTER TABLE "leads"."leads" FORCE ROW LEVEL SECURITY;');
    expect(allSql).toContain('DROP POLICY IF EXISTS tenant_isolation ON "leads"."leads";');
    expect(allSql).toContain(
      `CREATE POLICY tenant_isolation ON "leads"."leads" FOR ALL\n` +
        `  USING (tenant_id = current_setting('app.tenant_id', true))\n` +
        `  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));`,
    );
  });

  it("has the checks, the unique submission key and the two list indexes", () => {
    expect(allSql).toContain(
      `CONSTRAINT "leads_status_check" CHECK ("status" IN ('new', 'contacted', 'qualified', 'converted', 'rejected', 'spam'))`,
    );
    expect(allSql).toContain(
      `CONSTRAINT "leads_tracking_status_check" CHECK ("tracking_status" IN ('pending', 'suppressed', 'skipped_spam', 'sent', 'failed'))`,
    );
    expect(allSql).toContain(
      `CONSTRAINT "leads_spam_reason_check" CHECK ("spam_reason" IS NULL OR "spam_reason" IN ('honeypot', 'too_fast'))`,
    );
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "leads_tenant_id_submission_key_key" ON "leads"."leads" ("tenant_id", "submission_key");',
    );
    expect(allSql).toContain(
      'CREATE INDEX "leads_tenant_id_id_idx" ON "leads"."leads" ("tenant_id", "id" DESC);',
    );
    expect(allSql).toContain(
      'CREATE INDEX "leads_tenant_id_status_id_idx" ON "leads"."leads" ("tenant_id", "status", "id" DESC);',
    );
  });

  it("is registered in the datasource schemas list", () => {
    const main = readFileSync(join(migrationsDir, "..", "main.prisma"), "utf-8");
    expect(main).toMatch(/schemas\s*=\s*\[[^\]]*"leads"/);
  });
});

describe("tracking.ad_platform_connections — migration history matches the Prisma model (Lead Site Part D1)", () => {
  const allSql = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((dir) => readFileSync(join(migrationsDir, dir, "migration.sql"), "utf-8"))
    .join("\n")
    .replace(/\r\n/g, "\n");
  const model = /model AdPlatformConnection \{([\s\S]*?)\n\}/.exec(
    readFileSync(join(migrationsDir, "..", "tracking.prisma"), "utf-8").replace(/\r\n/g, "\n"),
  )?.[1];

  const modelColumns = (model ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//") && !line.startsWith("@@"))
    .map((line) => /@map\("(\w+)"\)/.exec(line)?.[1] ?? /^(\w+)\s/.exec(line)?.[1] ?? "");

  it("reads the model's columns", () => {
    expect(modelColumns).toHaveLength(11);
    expect(modelColumns).toContain("sealed_secret");
    expect(modelColumns).not.toContain("");
  });

  it("has exactly the model's columns", () => {
    expect([...columnsEverAddedTo("tracking", "ad_platform_connections", allSql)].sort()).toEqual(
      [...modelColumns].sort(),
    );
  });

  it("is RLS-forced with the exact tenant_isolation predicate", () => {
    const table = '"tracking"."ad_platform_connections"';
    expect(allSql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    expect(allSql).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
    expect(allSql).toContain(`DROP POLICY IF EXISTS tenant_isolation ON ${table};`);
    expect(allSql).toContain(
      `CREATE POLICY tenant_isolation ON ${table} FOR ALL\n` +
        `  USING (tenant_id = current_setting('app.tenant_id', true))\n` +
        `  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));`,
    );
  });

  it("has the platform CHECK, the no-secret-for-google-ads CHECK and the unique (tenant, platform) index", () => {
    expect(allSql).toContain(
      `CONSTRAINT "ad_platform_connections_platform_check" CHECK ("platform" IN ('meta', 'tiktok', 'snap', 'ga4', 'google_ads'))`,
    );
    expect(allSql).toContain(
      `CONSTRAINT "ad_platform_connections_google_ads_no_secret_check" CHECK ("sealed_secret" IS NULL OR "platform" <> 'google_ads')`,
    );
    expect(allSql).toContain(
      'CREATE UNIQUE INDEX "ad_platform_connections_tenant_id_platform_key" ON "tracking"."ad_platform_connections" ("tenant_id", "platform");',
    );
  });

  it("is additive: the migration only creates the table (no drop, no alter of existing objects)", () => {
    const sql = readFileSync(
      join(migrationsDir, "20261204000000_ad_platform_connections", "migration.sql"),
      "utf-8",
    ).replace(/\r\n/g, "\n");
    expect(sql).toMatch(/^SET row_security = off;$/m);
    expect(sql).toMatch(/^RESET row_security;$/m);
    expect(sql).not.toMatch(/\bDROP (TABLE|COLUMN|SCHEMA|INDEX)\b/i);
    expect(sql).not.toMatch(/\bALTER TABLE\b(?![^\n]*"ad_platform_connections")/i);
  });
});

/**
 * Tracking P1-D2: the durable delivery-retry queue. The generated client names every column of the
 * model whenever it reads the table, so a model with no migration behind it would break every sweep in
 * a deployment while the unit tests (fake-backed) stayed green.
 */
describe("tracking.delivery_retries — migration matches the Prisma model", () => {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const retrySql = readFileSync(
    join(migrationsDir, "20261205000000_tracking_delivery_retry", "migration.sql"),
    "utf-8",
  );

  function modelColumns(): string[] {
    const schema = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "tracking.prisma"),
      "utf-8",
    );
    const body = /model TrackingDeliveryRetry \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
    const columns: string[] = [];
    for (const line of body.split("\n")) {
      const field = /^\s+(\w+)\s+\w+[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  it("reads the model's fields (guards the parser above against matching nothing)", () => {
    expect(modelColumns()).toEqual(
      expect.arrayContaining(["id", "tenant_id", "event_id", "destination", "next_retry_at"]),
    );
  });

  it("every column the model declares is created by the migration", () => {
    const actual = columnsEverAddedTo("tracking", "delivery_retries", retrySql);
    for (const column of modelColumns()) {
      expect(actual.has(column), `expected "tracking"."delivery_retries"."${column}"`).toBe(true);
    }
  });

  it("carries the lease token the settlement fence needs (B4), created in the same unapplied migration", () => {
    expect(modelColumns()).toContain("lease_token");
    expect(columnsEverAddedTo("tracking", "delivery_retries", retrySql).has("lease_token")).toBe(
      true,
    );
    expect(retrySql).toMatch(/"lease_token"\s+TEXT,/);
    // additive within the one migration: nothing alters the table afterwards
    expect(retrySql).not.toMatch(/ALTER TABLE "tracking"\."delivery_retries" ADD COLUMN/);
  });

  it("is RLS-forced, tenant-isolated, readable cross-tenant for the due scan, with a tenant-led unique key", () => {
    expect(retrySql).toContain(
      'ALTER TABLE "tracking"."delivery_retries" FORCE ROW LEVEL SECURITY;',
    );
    expect(retrySql).toContain(
      'CREATE POLICY tenant_isolation ON "tracking"."delivery_retries" FOR ALL',
    );
    // the cross-tenant read is closed unless the transaction-local switch is on (review A1), pending rows only
    expect(retrySql).toMatch(
      /CREATE POLICY due_scan_read ON "tracking"\."delivery_retries" FOR SELECT\s+USING \(current_setting\('app\.tracking_retry_scan', true\) = 'on' AND status = 'pending'\);/,
    );
    expect(retrySql).not.toMatch(/due_scan_read[^;]*USING \(true\)/);
    expect(retrySql).toContain(
      'CREATE UNIQUE INDEX "delivery_retries_tenant_id_event_id_destination_key" ON "tracking"."delivery_retries" ("tenant_id", "event_id", "destination")',
    );
    expect(retrySql).toContain("CHECK (\"status\" IN ('pending', 'delivered', 'dead_lettered'))");
  });

  it("is the only migration at 20261205000000 (the profiles migration takes the next stamp)", () => {
    expect(dirs.filter((dir) => dir.startsWith("20261205000000"))).toEqual([
      "20261205000000_tracking_delivery_retry",
    ]);
  });
});

/**
 * Tracking P1-D4: the TrackingProfile store. The generated client names every column of the model on every
 * read, so a model with no migration behind it would break each ingest in a deployment while the fake-backed unit
 * tests stayed green. Also pins the privacy shape: hashes only, tenant isolation, the retention scan policy.
 */
describe("tracking.tracking_profiles — migration matches the Prisma model", () => {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const profilesSql = readFileSync(
    join(migrationsDir, "20261206000000_tracking_profiles", "migration.sql"),
    "utf-8",
  );
  const schema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "tracking.prisma"),
    "utf-8",
  );

  function modelColumns(model: string): string[] {
    const body = new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`).exec(schema)?.[1] ?? "";
    const columns: string[] = [];
    for (const line of body.split("\n")) {
      const field = /^\s+(\w+)\s+[A-Za-z]+(\[\])?[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  it("reads the model's fields (guards the parser above against matching nothing)", () => {
    expect(modelColumns("TrackingProfile")).toEqual(
      expect.arrayContaining([
        "id",
        "tenant_id",
        "visitor_id",
        "email_std",
        "lead_ids",
        "click_ids",
      ]),
    );
  });

  it("every column the model declares is created by the migration", () => {
    const actual = columnsEverAddedTo("tracking", "tracking_profiles", profilesSql);
    for (const column of modelColumns("TrackingProfile")) {
      expect(actual.has(column), `expected "tracking"."tracking_profiles"."${column}"`).toBe(true);
    }
  });

  it("adds the redaction marker to the event records, nullable, matching the model", () => {
    const added = columnsEverAddedTo("tracking", "tracking_event_records", profilesSql);
    expect(added.has("network_redacted_at")).toBe(true);
    expect(modelColumns("TrackingEventRecord")).toContain("network_redacted_at");
    expect(profilesSql).toContain('ADD COLUMN "network_redacted_at" TIMESTAMP(3);');
    expect(profilesSql).toContain("tracking_event_records_redaction_scan_idx");
    expect(schema).toContain('map: "tracking_event_records_redaction_scan_idx"');
  });

  it("is RLS-forced and tenant-isolated; the cross-tenant scan is open only behind an explicit setting", () => {
    expect(profilesSql).toContain(
      'ALTER TABLE "tracking"."tracking_profiles" ENABLE ROW LEVEL SECURITY;',
    );
    expect(profilesSql).toContain(
      'ALTER TABLE "tracking"."tracking_profiles" FORCE ROW LEVEL SECURITY;',
    );
    expect(profilesSql).toContain(
      'CREATE POLICY tenant_isolation ON "tracking"."tracking_profiles" FOR ALL',
    );
    expect(profilesSql).toContain("current_setting('app.retention_scan', true) = 'on'");
    // never an unconditional read policy on a table of hashed identity
    expect(profilesSql).not.toMatch(/FOR SELECT\s+USING \(true\)/);
  });

  it("indexes the lookup keys tenant-first: visitor (unique), customer, email hash, phone hash", () => {
    for (const index of [
      'CREATE UNIQUE INDEX "tracking_profiles_tenant_id_visitor_id_key" ON "tracking"."tracking_profiles" ("tenant_id", "visitor_id")',
      'CREATE INDEX "tracking_profiles_tenant_id_customer_id_idx" ON "tracking"."tracking_profiles" ("tenant_id", "customer_id")',
      'CREATE INDEX "tracking_profiles_tenant_id_email_std_idx" ON "tracking"."tracking_profiles" ("tenant_id", "email_std")',
      'CREATE INDEX "tracking_profiles_tenant_id_phone_e164_idx" ON "tracking"."tracking_profiles" ("tenant_id", "phone_e164")',
    ]) {
      expect(profilesSql).toContain(index);
    }
  });

  it("stores no raw identity: no plain email / phone / name column exists", () => {
    const actual = columnsEverAddedTo("tracking", "tracking_profiles", profilesSql);
    for (const raw of ["email", "phone", "first_name", "last_name", "name", "address"]) {
      expect(actual.has(raw), `raw column "${raw}" must not exist`).toBe(false);
    }
  });

  it("is the only migration at 20261206000000 (blocked IPs take the next stamp)", () => {
    expect(dirs.filter((dir) => dir.startsWith("20261206000000"))).toEqual([
      "20261206000000_tracking_profiles",
    ]);
  });
});

/**
 * Tracking P1-D9: the per-store IP block list. A model with no migration behind it would break every read of the
 * list in a deployment while the in-memory-backed unit tests stayed green; and a tenant table without a forced,
 * tenant-scoped policy would let one merchant read (or write) another's list.
 */
describe("tracking.blocked_ips — migration matches the Prisma model", () => {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const blockedSql = readFileSync(
    join(migrationsDir, "20261207000000_tracking_blocked_ips", "migration.sql"),
    "utf-8",
  );
  const schema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "tracking.prisma"),
    "utf-8",
  );

  function modelColumns(model: string): string[] {
    const body = new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`).exec(schema)?.[1] ?? "";
    const columns: string[] = [];
    for (const line of body.split("\n")) {
      const field = /^\s+(\w+)\s+[A-Za-z]+(\[\])?[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  it("reads the model's fields (guards the parser above against matching nothing)", () => {
    expect(modelColumns("TrackingBlockedIp")).toEqual(
      expect.arrayContaining(["id", "tenant_id", "cidr", "note", "created_at", "created_by"]),
    );
  });

  it("every column the model declares is created by the migration", () => {
    const actual = columnsEverAddedTo("tracking", "blocked_ips", blockedSql);
    for (const column of modelColumns("TrackingBlockedIp")) {
      expect(actual.has(column), `expected "tracking"."blocked_ips"."${column}"`).toBe(true);
    }
  });

  it("is RLS-enabled AND forced, with a tenant_isolation policy that checks reads and writes", () => {
    expect(blockedSql).toContain('ALTER TABLE "tracking"."blocked_ips" ENABLE ROW LEVEL SECURITY;');
    expect(blockedSql).toContain('ALTER TABLE "tracking"."blocked_ips" FORCE ROW LEVEL SECURITY;');
    expect(blockedSql).toContain(
      'CREATE POLICY tenant_isolation ON "tracking"."blocked_ips" FOR ALL',
    );
    expect(blockedSql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(blockedSql).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
    // never an open read policy on a tenant's list
    expect(blockedSql).not.toMatch(/USING \(true\)/);
  });

  it("keeps one row per (tenant, range) — a repeat add is a unique-key no-op — and indexes tenant-first", () => {
    expect(blockedSql).toContain(
      'CREATE UNIQUE INDEX "blocked_ips_tenant_id_cidr_key" ON "tracking"."blocked_ips" ("tenant_id", "cidr")',
    );
    expect(blockedSql).toContain(
      'CREATE INDEX "blocked_ips_tenant_id_created_at_idx" ON "tracking"."blocked_ips" ("tenant_id", "created_at")',
    );
    expect(schema).toMatch(/model TrackingBlockedIp \{[\s\S]*@@unique\(\[tenantId, cidr\]\)/);
  });

  it("adds the fingerprint lookup index the model declares, and nothing else to the profiles table", () => {
    expect(blockedSql).toContain(
      'CREATE INDEX "tracking_profiles_tenant_id_fingerprint_id_idx"\n  ON "tracking"."tracking_profiles" ("tenant_id", "fingerprint_id");',
    );
    expect(schema).toContain("@@index([tenantId, fingerprintId])");
    expect(blockedSql).not.toMatch(/ALTER TABLE "tracking"\."tracking_profiles" (ADD|DROP)/);
  });

  it("is additive: nothing is dropped or rewritten", () => {
    expect(blockedSql).not.toMatch(/\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i);
    expect(blockedSql).not.toMatch(/\bUPDATE\b|\bDELETE\b|\bTRUNCATE\b/i);
  });

  it("is the only migration at 20261207000000", () => {
    expect(dirs.filter((dir) => dir.startsWith("20261207000000"))).toEqual([
      "20261207000000_tracking_blocked_ips",
    ]);
  });
});

/**
 * Tracking P2-D1: `tracking.store_tracking_settings`, hand-written and applied by the owner before the release whose
 * runtime reads it. A model without its migration would 500 the settings routes and, because the ingest runtime reads
 * the policy for every event, fall back to the default policy for every store in a deployment while the in-memory
 * tests stayed green; a tenant table without a forced, tenant-scoped policy would let one merchant read (or write)
 * another's consent policy.
 */
describe("tracking.store_tracking_settings — migration matches the Prisma model", () => {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  // hand-written files are CRLF in a Windows working tree: compare on LF
  const settingsSql = readFileSync(
    join(migrationsDir, "20261208000000_tracking_store_settings", "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const schema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "tracking.prisma"),
    "utf-8",
  ).replace(/\r\n/g, "\n");

  function modelColumns(model: string): string[] {
    const start = schema.indexOf(`model ${model} {`);
    const body = start < 0 ? "" : schema.slice(start, schema.indexOf("\n}", start));
    const columns: string[] = [];
    for (const line of body.split("\n")) {
      const field = /^\s+(\w+)\s+[A-Za-z]+(\[\])?[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  it("reads the model's fields (guards the parser above against matching nothing)", () => {
    expect(modelColumns("TrackingStoreSettings")).toEqual(
      expect.arrayContaining([
        "tenant_id",
        "consent_policy",
        "cookie_notice_enabled",
        "version",
        "updated_at",
      ]),
    );
  });

  it("every column the model declares is created by the migration", () => {
    const actual = columnsEverAddedTo("tracking", "store_tracking_settings", settingsSql);
    for (const column of modelColumns("TrackingStoreSettings")) {
      expect(actual.has(column), `expected "tracking"."store_tracking_settings"."${column}"`).toBe(
        true,
      );
    }
  });

  it("is keyed by the tenant: one row per store, tenant id as the primary key", () => {
    expect(settingsSql).toContain(
      'CONSTRAINT "store_tracking_settings_pkey" PRIMARY KEY ("tenant_id")',
    );
    expect(schema).toMatch(
      /model TrackingStoreSettings \{\s+tenantId\s+String\s+@id @map\("tenant_id"\)/,
    );
    expect(schema).toContain('@@map("store_tracking_settings")');
  });

  it("is RLS-enabled AND forced, with a tenant_isolation policy that checks reads and writes", () => {
    expect(settingsSql).toContain(
      'ALTER TABLE "tracking"."store_tracking_settings" ENABLE ROW LEVEL SECURITY;',
    );
    expect(settingsSql).toContain(
      'ALTER TABLE "tracking"."store_tracking_settings" FORCE ROW LEVEL SECURITY;',
    );
    expect(settingsSql).toContain(
      'CREATE POLICY tenant_isolation ON "tracking"."store_tracking_settings" FOR ALL',
    );
    expect(settingsSql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(settingsSql).toContain(
      "WITH CHECK (tenant_id = current_setting('app.tenant_id', true))",
    );
    // never an open read policy on a tenant's settings
    expect(settingsSql).not.toMatch(/USING \(true\)/);
  });

  it("defaults to today's behaviour (notice_only, notice shown) and refuses any other policy", () => {
    expect(settingsSql).toContain(
      `"consent_policy"        TEXT         NOT NULL DEFAULT 'notice_only'`,
    );
    expect(settingsSql).toContain(`CHECK ("consent_policy" IN ('notice_only', 'opt_in'))`);
    expect(settingsSql).toContain(`"cookie_notice_enabled" BOOLEAN      NOT NULL DEFAULT true`);
    expect(schema).toContain('@default("notice_only") @map("consent_policy")');
    expect(schema).toContain('@default(true) @map("cookie_notice_enabled")');
  });

  it("is additive: one new table, nothing dropped or rewritten (the policy DROP is the idempotent re-create)", () => {
    expect(settingsSql).not.toMatch(/\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i);
    expect(settingsSql).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE)\b/i);
    expect(settingsSql.match(/CREATE TABLE/g)).toHaveLength(1);
  });

  it("is the only migration at 20261208000000", () => {
    expect(dirs.filter((dir) => dir.startsWith("20261208000000"))).toEqual([
      "20261208000000_tracking_store_settings",
    ]);
  });
});

/**
 * Tracking P2-D8: `tracking.attribution_snapshots`, hand-written and applied by the owner before the release whose
 * checkout route writes it. A model without its migration would make every `complete` call fail its (swallowed)
 * snapshot write while the in-memory tests stayed green and every Purchase would go out with no visitor; a tenant
 * table without a forced, tenant-scoped policy would let one merchant read another's visitor IPs and click ids; a
 * missing retention policy would keep IPs forever.
 */
describe("tracking.attribution_snapshots — migration matches the Prisma model", () => {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const snapshotSql = readFileSync(
    join(migrationsDir, "20261209000000_tracking_attribution_snapshots", "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const schema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "tracking.prisma"),
    "utf-8",
  ).replace(/\r\n/g, "\n");

  function modelColumns(model: string): string[] {
    const body = new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`).exec(schema)?.[1] ?? "";
    const columns: string[] = [];
    for (const line of body.split("\n")) {
      const field = /^\s+(\w+)\s+[A-Za-z]+(\[\])?[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  it("reads the model's fields (guards the parser above against matching nothing)", () => {
    expect(modelColumns("TrackingAttributionSnapshot")).toEqual(
      expect.arrayContaining([
        "tenant_id",
        "subject_kind",
        "subject_ref",
        "visitor_id",
        "ip",
        "user_agent",
        "click_ids",
        "captured_at",
        "network_redacted_at",
      ]),
    );
  });

  it("every column the model declares is created by the migration", () => {
    const actual = columnsEverAddedTo("tracking", "attribution_snapshots", snapshotSql);
    for (const column of modelColumns("TrackingAttributionSnapshot")) {
      expect(actual.has(column), `expected "tracking"."attribution_snapshots"."${column}"`).toBe(
        true,
      );
    }
  });

  it("is keyed (tenant, kind, ref) so a second write for a subject is a conflict, tenant first", () => {
    expect(snapshotSql).toContain(
      'CONSTRAINT "attribution_snapshots_pkey" PRIMARY KEY ("tenant_id", "subject_kind", "subject_ref")',
    );
    expect(schema).toMatch(
      /model TrackingAttributionSnapshot \{[\s\S]*@@id\(\[tenantId, subjectKind, subjectRef\]\)/,
    );
    expect(schema).toContain('@@map("attribution_snapshots")');
    expect(snapshotSql).toContain(
      'CREATE INDEX "attribution_snapshots_tenant_id_captured_at_idx" ON "tracking"."attribution_snapshots" ("tenant_id", "captured_at")',
    );
    expect(schema).toContain("@@index([tenantId, capturedAt])");
  });

  it("limits the subject kind to checkout and lead", () => {
    expect(snapshotSql).toContain(`CHECK ("subject_kind" IN ('checkout', 'lead'))`);
  });

  it("is RLS-enabled AND forced, with a tenant_isolation policy that checks reads and writes", () => {
    expect(snapshotSql).toContain(
      'ALTER TABLE "tracking"."attribution_snapshots" ENABLE ROW LEVEL SECURITY;',
    );
    expect(snapshotSql).toContain(
      'ALTER TABLE "tracking"."attribution_snapshots" FORCE ROW LEVEL SECURITY;',
    );
    expect(snapshotSql).toContain(
      'CREATE POLICY tenant_isolation ON "tracking"."attribution_snapshots" FOR ALL',
    );
    expect(snapshotSql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(snapshotSql).toContain(
      "WITH CHECK (tenant_id = current_setting('app.tenant_id', true))",
    );
  });

  it("the only cross-tenant read is the retention scan, behind its explicit switch, and SELECT only", () => {
    expect(snapshotSql).toContain(
      "CREATE POLICY retention_scan_read ON \"tracking\".\"attribution_snapshots\" FOR SELECT\n  USING (current_setting('app.retention_scan', true) = 'on');",
    );
    expect(snapshotSql).not.toMatch(/USING \(true\)/);
    expect(snapshotSql.match(/CREATE POLICY/g)).toHaveLength(2);
  });

  it("holds the network columns the retention nulls, and no contact data", () => {
    expect(snapshotSql).toContain('"ip"                  TEXT,');
    expect(snapshotSql).toContain('"user_agent"          TEXT,');
    expect(snapshotSql).toContain('"network_redacted_at" TIMESTAMP(3)');
    const columns = modelColumns("TrackingAttributionSnapshot");
    for (const forbidden of ["email", "phone", "name", "address"]) {
      expect(columns.filter((column) => column.includes(forbidden))).toEqual([]);
    }
  });

  it("is additive: one new table, nothing dropped or rewritten (the policy DROP is the idempotent re-create)", () => {
    expect(snapshotSql).not.toMatch(/\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i);
    expect(snapshotSql).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE)\b/i);
    expect(snapshotSql.match(/CREATE TABLE/g)).toHaveLength(1);
    expect(snapshotSql).not.toMatch(
      /ALTER TABLE "tracking"\."(?!attribution_snapshots)\w+" (ADD|DROP)/,
    );
  });

  it("is the only migration at 20261209000000, and sorts after the settings migration", () => {
    expect(dirs.filter((dir) => dir.startsWith("20261209000000"))).toEqual([
      "20261209000000_tracking_attribution_snapshots",
    ]);
    expect(dirs.indexOf("20261209000000_tracking_attribution_snapshots")).toBeGreaterThan(
      dirs.indexOf("20261208000000_tracking_store_settings"),
    );
  });
});

describe("leads.leads tracking sweep — migration matches the Prisma model (P2-D9)", () => {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const sweepSql = readFileSync(
    join(migrationsDir, "20261210000000_leads_tracking_pending", "migration.sql"),
    "utf-8",
  );
  const sweep = sweepSql.replace(/\r\n/g, "\n");
  const schema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "leads.prisma"),
    "utf-8",
  ).replace(/\r\n/g, "\n");

  it("is hand-written: it opens with its own explanation, switches row security off and back on", () => {
    // (line endings are not asserted: the working tree is CRLF on Windows, the repository normalises to LF)
    expect(sweep.startsWith("-- Tracking P2-D9")).toBe(true);
    expect(sweep).toContain("NOT applied by the agent");
    expect(sweep).toContain("SET row_security = off;");
    expect(sweep.trimEnd().endsWith("RESET row_security;")).toBe(true);
  });

  it("creates the (tenant, tracking status, created at) index the model declares, tenant first", () => {
    expect(sweep).toContain(
      'CREATE INDEX "leads_tenant_id_tracking_status_created_at_idx" ON "leads"."leads" ("tenant_id", "tracking_status", "created_at");',
    );
    expect(schema).toContain("@@index([tenantId, trackingStatus, createdAt])");
  });

  it("keeps the table RLS-enabled and forced", () => {
    expect(sweep).toContain('ALTER TABLE "leads"."leads" ENABLE ROW LEVEL SECURITY;');
    expect(sweep).toContain('ALTER TABLE "leads"."leads" FORCE ROW LEVEL SECURITY;');
  });

  it("the only cross-tenant read is the sweep scan: SELECT only, pending rows only, behind its explicit switch", () => {
    expect(sweep).toContain(
      "CREATE POLICY tracking_sweep_read ON \"leads\".\"leads\" FOR SELECT\n  USING (current_setting('app.tracking_sweep', true) = 'on' AND tracking_status = 'pending');",
    );
    expect(sweep).not.toMatch(/USING \(true\)/);
    expect(sweep.match(/CREATE POLICY/g)).toHaveLength(1);
    // no write policy, no widening of tenant_isolation
    expect(sweep).not.toMatch(/FOR (ALL|INSERT|UPDATE|DELETE)/);
  });

  it("is additive: no column, no table, nothing dropped or rewritten (the policy DROP is the idempotent re-create)", () => {
    expect(sweep).not.toMatch(/\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i);
    expect(sweep).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE)\b/i);
    expect(sweep).not.toMatch(/CREATE TABLE|ADD COLUMN|ALTER COLUMN/i);
    expect(sweep.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(1);
  });

  it("is the only migration at 20261210000000 and sorts after the snapshot migration", () => {
    expect(dirs.filter((dir) => dir.startsWith("20261210000000"))).toEqual([
      "20261210000000_leads_tracking_pending",
    ]);
    expect(dirs.indexOf("20261210000000_leads_tracking_pending")).toBeGreaterThan(
      dirs.indexOf("20261209000000_tracking_attribution_snapshots"),
    );
  });
});

/**
 * Wave 3a-2 (W3a-D4/D8): `inventory.inventory_adjustments`, hand-written and applied by the owner before the release
 * whose stock routes write it. A model without its migration would fail every staff stock change (the history row is
 * written in the same transaction), a table without a forced tenant-scoped policy would let one merchant read another's
 * stock history, and a missing CHECK would let a bad kind/reason/zero delta into an audit trail.
 */
describe("inventory.inventory_adjustments — migration matches the Prisma model", () => {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const migrationName = "20261211000000_inventory_adjustments";
  const sql = readFileSync(join(migrationsDir, migrationName, "migration.sql"), "utf-8").replace(
    /\r\n/g,
    "\n",
  );
  const followUpName = "20261213000000_inventory_order_shipment";
  const followUpSql = readFileSync(
    join(migrationsDir, followUpName, "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const returnsRestockName = "20261214000000_returns_restock";
  const returnsRestockSql = readFileSync(
    join(migrationsDir, returnsRestockName, "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const refundRestockSql = readFileSync(
    join(migrationsDir, "20261217000000_order_refund_restock", "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const schema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "inventory.prisma"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const modelBody = /model InventoryAdjustment \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";

  function modelColumns(): string[] {
    const columns: string[] = [];
    for (const line of modelBody.split("\n")) {
      const field = /^\s+(\w+)\s+[A-Za-z]+(\[\])?[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  /** The SQL without its header comments (prose may mention words the assertions forbid). */
  function statementsOf(text: string): string {
    return text
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n");
  }

  function createBody(): string {
    return (
      /CREATE TABLE "inventory"\."inventory_adjustments" \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? ""
    );
  }

  /** The full column definition (it may continue on the next indented line for a CHECK). */
  function columnDefinition(column: string): string {
    const body = createBody();
    const start = body.indexOf(`  "${column}" `);
    if (start === -1) return "";
    const rest = body.slice(start + 1);
    const next = rest.search(/\n {2}"?[A-Za-z]/);
    return next === -1 ? rest : rest.slice(0, next);
  }

  const notNullColumns = [
    "id",
    "tenant_id",
    "item_id",
    "product_ref",
    "warehouse_id",
    "kind",
    "reason",
    "delta",
    "on_hand_after",
    "reserved_after",
    "created_at",
  ];
  const nullableColumns = ["variant_ref", "actor_id", "note"];

  it("reads the model's fields (guards the parser above against matching nothing)", () => {
    expect.hasAssertions();
    expect(modelColumns()).toEqual(
      expect.arrayContaining([
        "tenant_id",
        "item_id",
        "variant_ref",
        "on_hand_after",
        "created_at",
      ]),
    );
  });

  it("every column the model declares is created by the migration", () => {
    expect.hasAssertions();
    // the 3a-2 table PLUS the follow-up migrations' additive columns (order_ref, fulfillment_order_id, return_request_id, refund_request_id)
    const actual = columnsEverAddedTo(
      "inventory",
      "inventory_adjustments",
      `${sql}\n${followUpSql}\n${returnsRestockSql}\n${refundRestockSql}`,
    );
    for (const column of modelColumns()) {
      expect(actual.has(column), `expected "inventory"."inventory_adjustments"."${column}"`).toBe(
        true,
      );
    }
    expect([...actual].sort()).toEqual([...modelColumns()].sort());
  });

  it("nullability matches: variant_ref, actor_id, note nullable; every other column NOT NULL", () => {
    expect.hasAssertions();
    for (const column of notNullColumns) {
      expect(columnDefinition(column), column).toMatch(/\bNOT NULL\b/);
    }
    for (const column of nullableColumns) {
      expect(columnDefinition(column), column).not.toMatch(/\bNOT NULL\b/);
    }
    expect(modelBody).toMatch(/variantRef\s+String\?/);
    expect(modelBody).toMatch(/actorId\s+String\?/);
    expect(modelBody).toMatch(/note\s+String\?/);
    expect(modelBody).not.toMatch(/itemId\s+String\?/);
  });

  it("reason defaults to 'correction' and created_at has a default", () => {
    expect.hasAssertions();
    expect(columnDefinition("reason")).toContain("DEFAULT 'correction'");
    expect(columnDefinition("created_at")).toContain("DEFAULT CURRENT_TIMESTAMP");
    expect(modelBody).toContain('@default("correction")');
    expect(modelBody).toMatch(/createdAt\s+DateTime\s+@default\(now\(\)\)/);
  });

  it("the six CHECK constraints exist with their predicates (kind, reason, delta_nonzero, on_hand_after, reserved_after, note_length)", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `CONSTRAINT "inventory_adjustments_kind_check" CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in'))`,
    );
    expect(sql).toContain(
      `CONSTRAINT "inventory_adjustments_reason_check" CHECK ("reason" IN ('correction', 'count', 'received', 'return_restock', 'damaged', 'theft_or_loss', 'promotion_or_donation'))`,
    );
    expect(sql).toContain(
      `CONSTRAINT "inventory_adjustments_delta_nonzero_check" CHECK ("delta" <> 0)`,
    );
    expect(sql).toContain(
      `CONSTRAINT "inventory_adjustments_on_hand_after_check" CHECK ("on_hand_after" >= 0)`,
    );
    expect(sql).toContain(
      `CONSTRAINT "inventory_adjustments_reserved_after_check" CHECK ("reserved_after" >= 0 AND "reserved_after" <= "on_hand_after")`,
    );
    expect(sql).toContain(
      `CONSTRAINT "inventory_adjustments_note_length_check" CHECK ("note" IS NULL OR char_length("note") BETWEEN 1 AND 200)`,
    );
    expect(sql.match(/CONSTRAINT "\w+" CHECK \(/g)).toHaveLength(6);
  });

  it("the three indexes are named, tenant-first and DESC in the migration and pinned with map: in the schema", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      'CREATE INDEX "inventory_adjustments_tenant_created_idx"\n  ON "inventory"."inventory_adjustments" ("tenant_id", "created_at" DESC, "id" DESC);',
    );
    expect(sql).toContain(
      'CREATE INDEX "inventory_adjustments_tenant_variant_idx"\n  ON "inventory"."inventory_adjustments" ("tenant_id", "product_ref", "variant_ref", "created_at" DESC, "id" DESC);',
    );
    expect(sql).toContain(
      'CREATE INDEX "inventory_adjustments_tenant_item_idx"\n  ON "inventory"."inventory_adjustments" ("tenant_id", "item_id", "created_at" DESC, "id" DESC);',
    );
    expect(sql.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(3);
    expect(schema).toContain(
      '@@index([tenantId, createdAt(sort: Desc), id(sort: Desc)], map: "inventory_adjustments_tenant_created_idx")',
    );
    expect(schema).toContain(
      '@@index([tenantId, productRef, variantRef, createdAt(sort: Desc), id(sort: Desc)], map: "inventory_adjustments_tenant_variant_idx")',
    );
    expect(schema).toContain(
      '@@index([tenantId, itemId, createdAt(sort: Desc), id(sort: Desc)], map: "inventory_adjustments_tenant_item_idx")',
    );
    expect(schema).toMatch(/model InventoryAdjustment \{[\s\S]*@@map\("inventory_adjustments"\)/);
    expect(schema).toMatch(/model InventoryAdjustment \{[\s\S]*@@schema\("inventory"\)/);
  });

  it("has no foreign key (bare ids)", () => {
    expect.hasAssertions();
    expect(statementsOf(sql)).not.toMatch(/FOREIGN KEY|REFERENCES/i);
    expect(modelBody).not.toContain("@relation");
  });

  it("is RLS-ENABLED and FORCED", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      'ALTER TABLE "inventory"."inventory_adjustments" ENABLE ROW LEVEL SECURITY;',
    );
    expect(sql).toContain(
      'ALTER TABLE "inventory"."inventory_adjustments" FORCE ROW LEVEL SECURITY;',
    );
  });

  it("tenant_isolation policy has USING and WITH CHECK on current_setting('app.tenant_id', true)", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      'DROP POLICY IF EXISTS tenant_isolation ON "inventory"."inventory_adjustments";',
    );
    expect(sql).toContain(
      'CREATE POLICY tenant_isolation ON "inventory"."inventory_adjustments" FOR ALL',
    );
    expect(sql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql.match(/CREATE POLICY/g)).toHaveLength(1);
    expect(sql).not.toMatch(/USING \(true\)/);
  });

  it("is bracketed by SET row_security = off / RESET row_security and alters no other table", () => {
    expect.hasAssertions();
    const statements = sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();
    expect(statements.startsWith("SET row_security = off;")).toBe(true);
    expect(statements.endsWith("RESET row_security;")).toBe(true);
    expect(sql).not.toMatch(/ALTER TABLE "(?!inventory"\."inventory_adjustments")/);
    expect(sql).not.toMatch(/\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i);
    expect(sql).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|INSERT)\b/i);
    expect(sql.match(/CREATE TABLE/g)).toHaveLength(1);
  });

  it("is the only migration at 20261211000000 and sorts after the leads migration", () => {
    expect.hasAssertions();
    // (line endings are not asserted: the working tree is CRLF on Windows, the repository normalises to LF)
    expect(dirs.filter((dir) => dir.startsWith("20261211000000"))).toEqual([migrationName]);
    expect(dirs.indexOf(migrationName)).toBeGreaterThan(
      dirs.indexOf("20261210000000_leads_tracking_pending"),
    );
  });
});

/**
 * Wave 3b-1b-1: the follow-up that lets a dispatched fulfilment take stock out of On hand. Hand-written and applied by
 * the owner BEFORE the release whose runtime reads these columns (every Prisma read selects every model column, so an
 * unmigrated database fails reads, not only writes). Additive/relaxing only; RLS untouched.
 */
describe("inventory.inventory_adjustments + fulfillment.fulfillment_orders — order-shipment migration matches the Prisma models", () => {
  const name = "20261213000000_inventory_order_shipment";
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const sql = readFileSync(join(migrationsDir, name, "migration.sql"), "utf-8").replace(
    /\r\n/g,
    "\n",
  );
  const statements = sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .trim();
  const schemaDir = join(import.meta.dirname, "..", "prisma", "schema");
  const inventorySchema = readFileSync(join(schemaDir, "inventory.prisma"), "utf-8").replace(
    /\r\n/g,
    "\n",
  );
  const fulfillmentSchema = readFileSync(join(schemaDir, "fulfillment.prisma"), "utf-8").replace(
    /\r\n/g,
    "\n",
  );
  const adjustmentModel =
    /model InventoryAdjustment \{([\s\S]*?)\n\}/.exec(inventorySchema)?.[1] ?? "";
  const fulfillmentModel =
    /model FulfillmentOrder \{([\s\S]*?)\n\}/.exec(fulfillmentSchema)?.[1] ?? "";

  it("exists, is the only migration at 20261213000000 and sorts after the refunds migration", () => {
    expect.hasAssertions();
    expect(dirs.filter((dir) => dir.startsWith("20261213000000"))).toEqual([name]);
    expect(dirs.indexOf(name)).toBeGreaterThan(dirs.indexOf("20261212000000_order_refunds"));
  });

  it("adds exactly the two nullable inventory columns and models them as optional bare ids", () => {
    expect.hasAssertions();
    expect(columnsEverAddedTo("inventory", "inventory_adjustments", sql)).toEqual(
      new Set(["order_ref", "fulfillment_order_id"]),
    );
    expect(sql).toContain('ADD COLUMN "order_ref" TEXT,');
    expect(sql).toContain('ADD COLUMN "fulfillment_order_id" UUID;');
    expect(sql).not.toMatch(/ADD COLUMN "(order_ref|fulfillment_order_id)"[^,;]*NOT NULL/);
    expect(adjustmentModel).toMatch(/orderRef\s+String\?\s+@map\("order_ref"\)/);
    expect(adjustmentModel).toMatch(
      /fulfillmentOrderId\s+String\?\s+@map\("fulfillment_order_id"\)\s+@db\.Uuid/,
    );
    expect(adjustmentModel).not.toContain("@relation");
  });

  it("widens the kind CHECK to the five values and adds the order_shipment CHECK", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      'ALTER TABLE "inventory"."inventory_adjustments" DROP CONSTRAINT "inventory_adjustments_kind_check";',
    );
    expect(sql).toContain(
      `ADD CONSTRAINT "inventory_adjustments_kind_check"\n  CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment'));`,
    );
    expect(sql).toContain(
      `ADD CONSTRAINT "inventory_adjustments_order_shipment_check"\n  CHECK ("kind" <> 'order_shipment' OR ("order_ref" IS NOT NULL AND "fulfillment_order_id" IS NOT NULL AND "delta" < 0));`,
    );
    expect(sql.match(/ADD CONSTRAINT/g)).toHaveLength(2);
    expect(adjustmentModel).toContain(
      "receive | adjust | transfer_out | transfer_in | order_shipment",
    );
  });

  it("the unique claim index is partial on kind = 'order_shipment' with the exact key columns", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "inventory_adjustments_order_shipment_once_idx"\n  ON "inventory"."inventory_adjustments" ("tenant_id", "fulfillment_order_id", "item_id")\n  WHERE "kind" = 'order_shipment';`,
    );
    // partial indexes are migration-only: Prisma must not declare a full (non-partial) twin
    expect(adjustmentModel).not.toContain("order_shipment_once_idx");
    expect(adjustmentModel).not.toMatch(/@@unique/);
  });

  it("adds the three nullable fulfilment columns and models them as optional", () => {
    expect.hasAssertions();
    expect(columnsEverAddedTo("fulfillment", "fulfillment_orders", sql)).toEqual(
      new Set(["manual_carrier_name", "tracking_url", "dispatched_at"]),
    );
    expect(sql).toContain('ADD COLUMN "manual_carrier_name" TEXT,');
    expect(sql).toContain('ADD COLUMN "tracking_url" TEXT,');
    expect(sql).toContain('ADD COLUMN "dispatched_at" TIMESTAMP(3);');
    expect(fulfillmentModel).toMatch(
      /manualCarrierName\s+String\?\s+@map\("manual_carrier_name"\)/,
    );
    expect(fulfillmentModel).toMatch(/trackingUrl\s+String\?\s+@map\("tracking_url"\)/);
    expect(fulfillmentModel).toMatch(/dispatchedAt\s+DateTime\?\s+@map\("dispatched_at"\)/);
  });

  it("the fulfilment dispatch index is tenant-leading and partial on dispatched_at IS NOT NULL", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `CREATE INDEX "fulfillment_orders_dispatched_idx"\n  ON "fulfillment"."fulfillment_orders" ("tenant_id", "dispatched_at", "id")\n  WHERE "dispatched_at" IS NOT NULL;`,
    );
    expect(statements.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(2);
    expect(fulfillmentModel).not.toContain("fulfillment_orders_dispatched_idx");
    expect(fulfillmentModel).toContain("@@index([tenantId, orderRef])");
    expect(fulfillmentModel).toContain("@@index([tenantId, status])");
  });

  it("touches no RLS: no policy, row-level-security or grant statement anywhere", () => {
    expect.hasAssertions();
    expect(statements).not.toMatch(/\b(CREATE|ALTER|DROP)\s+POLICY\b/i);
    expect(statements).not.toMatch(/ROW LEVEL SECURITY/i);
    expect(statements).not.toMatch(/\bGRANT\b/i);
  });

  it("is bracketed by SET row_security = off / RESET row_security and only alters the two tables", () => {
    expect.hasAssertions();
    expect(statements.startsWith("SET row_security = off;")).toBe(true);
    expect(statements.endsWith("RESET row_security;")).toBe(true);
    expect(statements).not.toMatch(
      /ALTER TABLE "(?!inventory"\."inventory_adjustments"|fulfillment"\."fulfillment_orders")/,
    );
  });

  it("is additive: no drop of tables/columns/indexes/schemas, no data statements, no new table", () => {
    expect.hasAssertions();
    expect(statements).not.toMatch(/\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i);
    expect(statements).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|INSERT)\b/i);
    expect(statements).not.toMatch(/\bCREATE TABLE\b/i);
    // the one DROP is the kind CHECK it immediately re-adds, widened
    expect(statements.match(/DROP CONSTRAINT/g)).toHaveLength(1);
  });

  it("leaves actor_id nullable and untouched (system rows have no actor)", () => {
    expect.hasAssertions();
    expect(statements).not.toContain("actor_id");
    expect(adjustmentModel).toMatch(/actorId\s+String\?/);
  });

  it("has no foreign key (bare ids)", () => {
    expect.hasAssertions();
    expect(statements).not.toMatch(/FOREIGN KEY|REFERENCES/i);
  });
});

describe("orders.order_refunds — migration matches the Prisma model", () => {
  const name = "20261212000000_order_refunds";
  it("matches the columns, constraints, tenant policy and backfill", () => {
    expect.hasAssertions();
    const sql = readFileSync(join(migrationsDir, name, "migration.sql"), "utf-8").replace(
      /\r\n/g,
      "\n",
    );
    const schema = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "orders.prisma"),
      "utf-8",
    ).replace(/\r\n/g, "\n");
    const model = /model OrderRefund \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
    const fields = model.split("\n").flatMap((line) => {
      const field = /^\s+(\w+)\s+[A-Za-z]+[?]?(\s|$)/.exec(line);
      return field?.[1] === undefined ? [] : [/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]];
    });
    expect([...columnsEverAddedTo("orders", "order_refunds", sql)].sort()).toEqual(fields.sort());
    expect(fields).toHaveLength(10);
    for (const col of [
      "id",
      "tenant_id",
      "order_id",
      "source",
      "amount_minor",
      "currency",
      "refunded_at",
      "recorded_at",
    ]) {
      expect(sql).toMatch(new RegExp(`"${col}"\\s+[^\\n]*NOT NULL`));
    }
    for (const col of ["payment_intent_id", "payment_refund_id"]) {
      expect(sql).not.toMatch(new RegExp(`"${col}"\\s+[^\\n]*NOT NULL`));
    }
    expect(model).toMatch(/paymentIntentId\s+String\?/);
    expect(model).toMatch(/paymentRefundId\s+String\?/);
    expect(model).toMatch(/orderId\s+String\s/);
    expect(model).toMatch(/recordedAt\s+DateTime\s+@default\(now\(\)\)/);
    expect(sql).toMatch(/"recorded_at"\s+TIMESTAMP\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP/);
    expect(sql).toContain(
      `CONSTRAINT "order_refunds_source_check" CHECK ("source" IN ('order_route', 'returns', 'payments_route', 'backfill'))`,
    );
    expect(sql).toContain(
      `CONSTRAINT "order_refunds_amount_positive_check" CHECK ("amount_minor" > 0)`,
    );
    expect(sql).toContain(
      `CONSTRAINT "order_refunds_currency_length_check" CHECK (char_length("currency") = 3)`,
    );
    expect(sql.match(/CONSTRAINT "\w+" CHECK \(/g)).toHaveLength(3);
    expect(sql.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(2);
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "order_refunds_tenant_payment_refund_key"\n  ON "orders"."order_refunds" ("tenant_id", "payment_refund_id");',
    );
    expect(sql).toContain(
      'CREATE INDEX "order_refunds_tenant_order_idx"\n  ON "orders"."order_refunds" ("tenant_id", "order_id", "refunded_at");',
    );
    expect(sql).toContain(`WHEN r."idempotency_key" IS NULL THEN 'backfill'`);
    expect(sql).toContain(
      `WHEN left(r."idempotency_key", length(o."id"::text || ':order-refund')) = o."id"::text || ':order-refund' THEN 'order_route'`,
    );
    expect(sql).toContain(
      `WHEN r."idempotency_key" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:refund$'\n      AND lower(left(r."idempotency_key", 36)) <> o."id"::text THEN 'returns'`,
    );
    expect(sql).toContain(`ELSE 'payments_route'`);
    expect(model).toContain(
      '@@unique([tenantId, paymentRefundId], map: "order_refunds_tenant_payment_refund_key")',
    );
    expect(model).toContain(
      '@@index([tenantId, orderId, refundedAt], map: "order_refunds_tenant_order_idx")',
    );
    expect(model).toContain('@@map("order_refunds")');
    expect(model).toContain('@@schema("orders")');
    const statements = sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();
    expect(statements).not.toMatch(/FOREIGN KEY|REFERENCES/i);
    expect(model).not.toContain("@relation");
    expect(sql).toContain('ALTER TABLE "orders"."order_refunds" ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE "orders"."order_refunds" FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('DROP POLICY IF EXISTS tenant_isolation ON "orders"."order_refunds";');
    expect(sql).toContain('CREATE POLICY tenant_isolation ON "orders"."order_refunds" FOR ALL');
    expect(sql).toContain("USING (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
    expect(sql.match(/CREATE POLICY/g)).toHaveLength(1);
    expect(sql).not.toMatch(/USING \(true\)/);
    expect(statements.startsWith("SET row_security = off;")).toBe(true);
    expect(statements.endsWith("RESET row_security;")).toBe(true);
    expect(sql.match(/INSERT INTO/g)).toHaveLength(1);
    for (const fragment of [
      'INSERT INTO "orders"."order_refunds"',
      'ON CONFLICT ("tenant_id", "payment_refund_id") DO NOTHING',
      'FROM "payments"."refunds"',
      'JOIN "payments"."payment_intents"',
      'JOIN "orders"."orders"',
      `r."status" = 'completed'`,
      'o."id"::text = lower(pi."order_ref")',
    ])
      expect(sql).toContain(fragment);
    expect(statements).not.toMatch(
      /\b(UPDATE|DELETE|TRUNCATE)\b|\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i,
    );
    expect(sql).not.toMatch(/ALTER TABLE "(?!orders"\."order_refunds")/);
    expect(sql.match(/CREATE TABLE/g)).toHaveLength(1);
    expect(sql).not.toMatch(/^--.*\$\$/m);
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(dirs.filter((dir) => dir.startsWith("20261212000000"))).toEqual([name]);
    expect(dirs.indexOf(name)).toBeGreaterThan(
      dirs.indexOf("20261211000000_inventory_adjustments"),
    );
  });
});

/**
 * Wave 3b-1b-3 (T1b): the inventory half of `20261214000000_returns_restock` — the `order_return` ledger kind, its
 * return id, the claim index and the order-ledger read index. T2a appends the returns half (section 4) to the same
 * file; every assertion here is scoped to the inventory statements.
 */
describe("inventory.inventory_adjustments — returns-restock inventory half matches the Prisma model", () => {
  const name = "20261214000000_returns_restock";
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const sql = readFileSync(join(migrationsDir, name, "migration.sql"), "utf-8").replace(
    /\r\n/g,
    "\n",
  );
  const statements = sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .trim();
  const inventoryStatements = statements.split('ALTER TABLE "returns"."return_requests"')[0] ?? "";
  const inventorySchema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "inventory.prisma"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const adjustmentModel =
    /model InventoryAdjustment \{([\s\S]*?)\n\}/.exec(inventorySchema)?.[1] ?? "";

  const orderReturnCheck = `ADD CONSTRAINT "inventory_adjustments_order_return_check"
  CHECK (
    ("kind" = 'order_return'
      AND "order_ref" IS NOT NULL AND "order_ref" ~ '[^[:space:]]'
      AND "return_request_id" IS NOT NULL
      AND "fulfillment_order_id" IS NULL
      AND "delta" > 0
      AND "reason" = 'return_restock'
      AND "actor_id" IS NOT NULL AND "actor_id" ~ '[^[:space:]]')
    OR ("kind" <> 'order_return' AND "return_request_id" IS NULL)
  );`;

  it("exists, is the only migration at 20261214000000 and sorts after the order-shipment migration", () => {
    expect.hasAssertions();
    expect(dirs.filter((dir) => dir.startsWith("20261214000000"))).toEqual([name]);
    expect(dirs.indexOf(name)).toBeGreaterThan(
      dirs.indexOf("20261213000000_inventory_order_shipment"),
    );
  });

  it("adds exactly the one nullable column return_request_id and models it as an optional bare uuid", () => {
    expect.hasAssertions();
    expect(columnsEverAddedTo("inventory", "inventory_adjustments", sql)).toEqual(
      new Set(["return_request_id"]),
    );
    expect(sql).toContain('ADD COLUMN "return_request_id" UUID;');
    expect(adjustmentModel).toMatch(
      /returnRequestId\s+String\?\s+@map\("return_request_id"\)\s+@db\.Uuid/,
    );
    expect(adjustmentModel).not.toContain("@relation");
  });

  it("widens the kind CHECK to the six values in migration order", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      'ALTER TABLE "inventory"."inventory_adjustments" DROP CONSTRAINT "inventory_adjustments_kind_check";',
    );
    expect(sql).toContain(
      `ADD CONSTRAINT "inventory_adjustments_kind_check"\n  CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment', 'order_return'));`,
    );
    expect(adjustmentModel).toContain(
      "receive | adjust | transfer_out | transfer_in | order_shipment | order_return",
    );
  });

  it("leaves the shipment CHECK and the shipment claim index untouched", () => {
    expect.hasAssertions();
    expect(statements).not.toContain("inventory_adjustments_order_shipment_check");
    expect(statements).not.toContain("inventory_adjustments_order_shipment_once_idx");
  });

  it("the order_return CHECK carries every B2 rule with a non-whitespace test for order_ref and actor_id", () => {
    expect.hasAssertions();
    expect(sql).toContain(orderReturnCheck);
    for (const fragment of [
      `"order_ref" IS NOT NULL AND "order_ref" ~ '[^[:space:]]'`,
      `"return_request_id" IS NOT NULL`,
      `"fulfillment_order_id" IS NULL`,
      `"delta" > 0`,
      `"reason" = 'return_restock'`,
      `"actor_id" IS NOT NULL AND "actor_id" ~ '[^[:space:]]'`,
      `OR ("kind" <> 'order_return' AND "return_request_id" IS NULL)`,
    ]) {
      expect(statements, fragment).toContain(fragment);
    }
    // a btrim() test would let a tab/newline-only value through (btrim strips spaces only)
    expect(statements).not.toMatch(/btrim\(/);
    expect(inventoryStatements.match(/ADD CONSTRAINT/g)).toHaveLength(2);
  });

  it("the claim index is partial on kind = 'order_return' with the exact key columns", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "inventory_adjustments_order_return_once_idx"\n  ON "inventory"."inventory_adjustments" ("tenant_id", "return_request_id", "item_id")\n  WHERE "kind" = 'order_return';`,
    );
    expect(adjustmentModel).not.toContain("order_return_once_idx");
    expect(adjustmentModel).not.toMatch(/@@unique/);
  });

  it("the ledger read index is tenant-first and partial on the two system kinds", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `CREATE INDEX "inventory_adjustments_order_ledger_idx"\n  ON "inventory"."inventory_adjustments" ("tenant_id", "order_ref", "item_id")\n  WHERE "kind" IN ('order_shipment', 'order_return');`,
    );
    expect(inventoryStatements.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(2);
    expect(adjustmentModel).not.toMatch(/@@unique/);
    // the two indexes are named only inside doc comments, never declared
    expect(adjustmentModel).not.toMatch(/map:\s*"inventory_adjustments_order_ledger_idx"/);
  });

  it("touches no RLS: no policy, row-level-security or grant statement", () => {
    expect.hasAssertions();
    expect(statements).not.toMatch(/\b(CREATE|ALTER|DROP)\s+POLICY\b/i);
    expect(statements).not.toMatch(/ROW LEVEL SECURITY/i);
    expect(statements).not.toMatch(/\bGRANT\b/i);
  });

  it("is bracketed by SET row_security = off / RESET row_security and places returns section 4 before RESET", () => {
    expect.hasAssertions();
    expect(statements.startsWith("SET row_security = off;")).toBe(true);
    expect(statements.endsWith("RESET row_security;")).toBe(true);
    const section = sql.indexOf("-- 4. returns:");
    expect(section).toBeGreaterThan(sql.indexOf("CREATE INDEX"));
    expect(section).toBeLessThan(sql.lastIndexOf("RESET row_security;"));
    expect(inventoryStatements).not.toMatch(/ALTER TABLE "(?!inventory"\."inventory_adjustments")/);
  });

  it("is purely additive for the ledger: no DROP besides the one kind CHECK, no data statements, no new table", () => {
    expect.hasAssertions();
    expect(statements).not.toMatch(/\bDROP (TABLE|COLUMN|INDEX|SCHEMA)\b/i);
    expect(statements).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|INSERT)\b/i);
    expect(statements).not.toMatch(/\bCREATE TABLE\b/i);
    expect(statements.match(/DROP CONSTRAINT/g)).toHaveLength(1);
  });

  it("has no foreign key (bare ids)", () => {
    expect.hasAssertions();
    expect(statements).not.toMatch(/FOREIGN KEY|REFERENCES/i);
  });
});

/**
 * Wave 3b-1b-3 (T2a): the returns half (section 4) of `20261214000000_returns_restock` — the create-replay key and
 * digest, the durable accept decision and the receipt evidence on `returns.return_requests`. A model without its
 * columns would fail every returns read/write (Prisma selects them), a missing digest CHECK would let a non-hash into
 * the replay comparison, and a missing partial unique index would let two creates share one key.
 */
describe("returns.return_requests — submission key, digest, decision and receipt evidence (20261214000000)", () => {
  const read = (...parts: string[]): string =>
    readFileSync(join(migrationsDir, ...parts), "utf-8").replace(/\r\n/g, "\n");
  const sql = read("20261214000000_returns_restock", "migration.sql");
  const coreSql = read("20260712090000_returns_core_sprint411", "migration.sql");
  const statements = sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .trim();
  /** Only the statements that touch `returns.return_requests` (section 4). */
  const returnsStatements = statements
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.includes('"returns"."return_requests"'))
    .map((statement) => `${statement};`)
    .join("\n");
  const returnsSchema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "returns.prisma"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const requestModel = /model ReturnRequest \{([\s\S]*?)\n\}/.exec(returnsSchema)?.[1] ?? "";

  /** The model's SCALAR mapped columns: relation fields (`attempts ReturnAttempt[]`) are not columns. */
  function scalarModelColumns(): string[] {
    const scalarTypes = new Set([
      "String",
      "Int",
      "Json",
      "DateTime",
      "Boolean",
      "BigInt",
      "Decimal",
    ]);
    const columns: string[] = [];
    for (const line of requestModel.split("\n")) {
      const field = /^\s+(\w+)\s+([A-Za-z]+)(\[\])?[?]?(\s|$)/.exec(line);
      if (field?.[1] === undefined || field[2] === undefined) continue;
      if (!scalarTypes.has(field[2]) || field[3] !== undefined) continue;
      columns.push(/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]);
    }
    return columns;
  }

  it("adds exactly the four columns submission_key, submission_digest, decision and receipt_evidence", () => {
    expect.hasAssertions();
    expect(columnsEverAddedTo("returns", "return_requests", sql)).toEqual(
      new Set(["submission_key", "submission_digest", "decision", "receipt_evidence"]),
    );
  });

  it("types and defaults: the key pair is nullable TEXT, decision and receipt_evidence are JSONB NOT NULL DEFAULT '{}'", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `ALTER TABLE "returns"."return_requests"\n  ADD COLUMN "submission_key" TEXT,\n  ADD COLUMN "submission_digest" TEXT,\n  ADD COLUMN "decision" JSONB NOT NULL DEFAULT '{}',\n  ADD COLUMN "receipt_evidence" JSONB NOT NULL DEFAULT '{}';`,
    );
    expect(requestModel).toMatch(/submissionKey\s+String\?\s+@map\("submission_key"\)/);
    expect(requestModel).toMatch(/submissionDigest\s+String\?\s+@map\("submission_digest"\)/);
    expect(requestModel).toMatch(/decision\s+Json\s+@default\("\{\}"\)(?!\s+@map)/);
    expect(requestModel).toMatch(
      /receiptEvidence\s+Json\s+@default\("\{\}"\)\s+@map\("receipt_evidence"\)/,
    );
  });

  it("the three CHECKs: key/digest pair, key length 1..200 and lowercase-hex sha256 digest", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `ALTER TABLE "returns"."return_requests" ADD CONSTRAINT "return_requests_submission_pair_check"\n  CHECK (("submission_key" IS NULL) = ("submission_digest" IS NULL));`,
    );
    expect(sql).toContain(
      `ALTER TABLE "returns"."return_requests" ADD CONSTRAINT "return_requests_submission_key_len_check"\n  CHECK ("submission_key" IS NULL OR (length("submission_key") BETWEEN 1 AND 200));`,
    );
    expect(sql).toContain(
      `ALTER TABLE "returns"."return_requests" ADD CONSTRAINT "return_requests_submission_digest_check"\n  CHECK ("submission_digest" IS NULL OR "submission_digest" ~ '^[0-9a-f]{64}$');`,
    );
    expect(returnsStatements.match(/ADD CONSTRAINT/g)).toHaveLength(3);
  });

  it("the unique index is partial on a non-null key, tenant-first, SQL-only, and the model declares no @@unique", () => {
    expect.hasAssertions();
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "return_requests_submission_key_idx"\n  ON "returns"."return_requests" ("tenant_id", "submission_key")\n  WHERE "submission_key" IS NOT NULL;`,
    );
    expect(returnsStatements.match(/CREATE (UNIQUE )?INDEX/g)).toHaveLength(1);
    expect(requestModel).not.toMatch(/@@unique/);
    expect(requestModel).not.toContain("return_requests_submission_key_idx");
    // the two existing indexes are untouched
    expect(requestModel).toContain("@@index([tenantId, orderRef])");
    expect(requestModel).toContain("@@index([tenantId, status])");
  });

  it("cumulative columns: the core table plus section 4 equal the model's scalar columns (relation attempts excluded)", () => {
    expect.hasAssertions();
    const actual = columnsEverAddedTo("returns", "return_requests", `${coreSql}\n${sql}`);
    expect(scalarModelColumns()).not.toContain("attempts");
    expect(scalarModelColumns()).toEqual(
      expect.arrayContaining([
        "id",
        "tenant_id",
        "order_ref",
        "created_at",
        "decision",
        "submission_key",
      ]),
    );
    expect([...actual].sort()).toEqual([...scalarModelColumns()].sort());
  });

  it("RLS: section 4 issues no policy, row-level-security or grant statement (the table is already forced-RLS)", () => {
    expect.hasAssertions();
    expect(returnsStatements.length).toBeGreaterThan(0);
    expect(returnsStatements).not.toMatch(/\b(CREATE|ALTER|DROP)\s+POLICY\b/i);
    expect(returnsStatements).not.toMatch(/ROW LEVEL SECURITY/i);
    expect(returnsStatements).not.toMatch(/\bGRANT\b/i);
    // the table was created before the RLS migration's DO block, so that block already covers it
    const rls = read("20260823000000_rls_tenant_isolation", "migration.sql");
    expect(coreSql).toContain('CREATE TABLE "returns"."return_requests"');
    expect(rls).toMatch(/tenant_id/);
  });

  it("additive scope: section 4 only ALTERs/INDEXes return_requests, with no DROP, data statement, new table or foreign key", () => {
    expect.hasAssertions();
    expect(returnsStatements).not.toMatch(/\bDROP\b/i);
    expect(returnsStatements).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|INSERT)\b/i);
    expect(returnsStatements).not.toMatch(/\bCREATE TABLE\b/i);
    expect(returnsStatements).not.toMatch(/FOREIGN KEY|REFERENCES/i);
    // the inventory half is not inside the returns statements, and the returns half sits before RESET row_security
    expect(returnsStatements).not.toContain('"inventory"');
    expect(sql.indexOf("-- 4. returns:")).toBeLessThan(sql.lastIndexOf("RESET row_security;"));
    expect(sql.indexOf("-- 4. returns:")).toBeGreaterThan(
      sql.indexOf('CREATE INDEX "inventory_adjustments_order_ledger_idx"'),
    );
    for (const statement of returnsStatements.split(";").filter((s) => s.trim() !== "")) {
      expect(statement).toMatch(/^\s*(ALTER TABLE|CREATE UNIQUE INDEX) /);
    }
  });
});

describe("payments.refunds - the refund settlement migration (wave 3b-2a)", () => {
  const name = "20261215000000_refund_settlement";
  const read = () =>
    readFileSync(join(migrationsDir, name, "migration.sql"), "utf-8").replace(/\r\n/g, "\n");
  const statementsOf = (sql: string) =>
    sql
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();
  const refundModel = () => {
    const schema = readFileSync(
      join(import.meta.dirname, "..", "prisma", "schema", "payments.prisma"),
      "utf-8",
    ).replace(/\r\n/g, "\n");
    return /model Refund \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
  };
  const COLUMNS = ["failure_reason", "sent_at", "settled_at", "settled_by", "settlement_note"];

  it("adds exactly the five columns, all nullable, none with an inline default", () => {
    const sql = read();
    expect([...columnsEverAddedTo("payments", "refunds", sql)].sort()).toEqual(COLUMNS);
    // An inline default on ADD COLUMN would mark every historic row as sent.
    for (const definition of [
      'ADD COLUMN "sent_at" TIMESTAMP(3),',
      'ADD COLUMN "settled_at" TIMESTAMP(3),',
      'ADD COLUMN "settled_by" TEXT,',
      'ADD COLUMN "settlement_note" TEXT,',
      'ADD COLUMN "failure_reason" TEXT;',
    ]) {
      expect(sql).toContain(definition);
    }
    expect(statementsOf(sql)).not.toMatch(/NOT NULL/);
  });

  it("backfills only pending rows, and only then sets the default (N1: old rows count as sent)", () => {
    const sql = statementsOf(read());
    const backfill =
      'UPDATE "payments"."refunds"\n  SET "sent_at" = "occurred_at"\n  WHERE "status" = \'pending\' AND "sent_at" IS NULL;';
    const setDefault =
      'ALTER TABLE "payments"."refunds"\n  ALTER COLUMN "sent_at" SET DEFAULT CURRENT_TIMESTAMP;';
    expect(sql).toContain(backfill);
    expect(sql).toContain(setDefault);
    expect(sql.match(/\bUPDATE\b/g)).toHaveLength(1);
    expect(sql.indexOf("ADD COLUMN")).toBeGreaterThan(-1);
    expect(sql.indexOf(backfill)).toBeGreaterThan(sql.indexOf("ADD COLUMN"));
    expect(sql.indexOf(setDefault)).toBeGreaterThan(sql.indexOf(backfill));
  });

  it("adds the status CHECK without scanning under the lock first, then validates it", () => {
    const sql = read();
    const add =
      "ADD CONSTRAINT \"refunds_status_check\" CHECK (\"status\" IN ('pending', 'completed', 'failed')) NOT VALID;";
    const validate = 'VALIDATE CONSTRAINT "refunds_status_check";';
    expect(sql).toContain(add);
    expect(sql).toContain(validate);
    expect(sql.indexOf(validate)).toBeGreaterThan(sql.indexOf(add));
  });

  it("runs as one transaction with row security off, and touches nothing else", () => {
    const sql = read();
    const statements = statementsOf(sql);
    expect(sql).toMatch(/^-- .*ONE transaction/m);
    expect(statements).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\b/);
    expect(statements.startsWith("SET row_security = off;")).toBe(true);
    expect(statements.endsWith("RESET row_security;")).toBe(true);
    expect(statements).not.toMatch(/\b(POLICY|GRANT|DROP|DELETE|TRUNCATE|INSERT)\b|CREATE TABLE/);
    expect(statements).not.toMatch(/ALTER TABLE (?!"payments"\."refunds")/);
  });

  it("matches the Prisma model", () => {
    const model = refundModel();
    for (const field of [
      /sentAt\s+DateTime\?\s+@default\(now\(\)\)\s+@map\("sent_at"\)/,
      /settledAt\s+DateTime\?\s+@map\("settled_at"\)/,
      /settledBy\s+String\?\s+@map\("settled_by"\)/,
      /settlementNote\s+String\?\s+@map\("settlement_note"\)/,
      /failureReason\s+String\?\s+@map\("failure_reason"\)/,
    ]) {
      expect(model).toMatch(field);
    }
  });

  it("sorts after the previous migration under a prefix of its own", () => {
    const dirs = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(dirs.filter((dir) => dir.startsWith("20261215000000"))).toEqual([name]);
    expect(dirs.indexOf(name)).toBeGreaterThan(dirs.indexOf("20261214000000_returns_restock"));
  });
});

describe("orders.order_refund_requests - migration matches the Prisma models", () => {
  const restockSql = readFileSync(
    join(migrationsDir, "20261217000000_order_refund_restock", "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const sql = readFileSync(
    join(migrationsDir, "20261216000000_order_refund_requests", "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const schema = readFileSync(
    join(import.meta.dirname, "..", "prisma", "schema", "orders.prisma"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const statements = sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n");
  const columnsOf = (model: string): string[] => {
    const body = new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`).exec(schema)?.[1] ?? "";
    return body.split("\n").flatMap((line) => {
      const field = /^\s+(\w+)\s+(?:String|Int|Boolean|DateTime)\??(\s|$)/.exec(line);
      return field?.[1] === undefined ? [] : [/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]];
    });
  };

  it.each([
    ["order_refund_requests", "OrderRefundRequest", 13],
    ["order_refund_request_lines", "OrderRefundRequestLine", 9],
  ])("%s has the model's columns and its own forced tenant policy", (table, model, count) => {
    const columns = columnsOf(model);
    expect(columns).toHaveLength(count);
    const everAdded = columnsEverAddedTo("orders", table, `${sql}\n${restockSql}`);
    expect([...everAdded].sort()).toEqual([...columns].sort());
    expect(sql).toContain(`ALTER TABLE "orders"."${table}" ENABLE ROW LEVEL SECURITY;`);
    expect(sql).toContain(`ALTER TABLE "orders"."${table}" FORCE ROW LEVEL SECURITY;`);
    expect(sql).toContain(
      `CREATE POLICY tenant_isolation ON "orders"."${table}" FOR ALL\n` +
        "  USING (tenant_id = current_setting('app.tenant_id', true))\n" +
        "  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));",
    );
  });

  it("only adds: no change to a table that exists, no data written", () => {
    expect(statements.match(/CREATE TABLE/g)).toHaveLength(2);
    expect(statements.match(/CREATE POLICY/g)).toHaveLength(2);
    expect(statements).not.toMatch(/\b(UPDATE "|DELETE FROM|TRUNCATE|INSERT INTO|GRANT)\b/i);
    expect(statements).not.toMatch(/ALTER TABLE "orders"\."(?!order_refund_request)/);
    expect(statements).not.toMatch(/DROP (?!POLICY IF EXISTS)/);
  });
});

describe("20261217000000_order_refund_restock - refunded units go back in stock", () => {
  const sql = readFileSync(
    join(migrationsDir, "20261217000000_order_refund_restock", "migration.sql"),
    "utf-8",
  ).replace(/\r\n/g, "\n");
  const statements = sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .trim();

  it("widens the kind CHECK to the seven kinds, in the order the live worker accepts", () => {
    expect(statements).toContain(
      `ADD CONSTRAINT "inventory_adjustments_kind_check"\n  CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment', 'order_return', 'order_refund'));`,
    );
  });

  it("recreates the ledger index under its name with the three kinds the query names", () => {
    expect(statements).toContain(
      'DROP INDEX "inventory"."inventory_adjustments_order_ledger_idx";',
    );
    expect(statements).toContain(
      `CREATE INDEX "inventory_adjustments_order_ledger_idx"\n  ON "inventory"."inventory_adjustments" ("tenant_id", "order_ref", "item_id")\n  WHERE "kind" IN ('order_shipment', 'order_return', 'order_refund');`,
    );
  });

  it("leaves the shipment objects the worker vouches for alone, and writes no data", () => {
    expect(statements).not.toContain("inventory_adjustments_order_shipment_");
    expect(statements).not.toMatch(
      /\b(UPDATE|DELETE|TRUNCATE|INSERT|GRANT|POLICY|REFERENCES)\b|CREATE TABLE|DROP COLUMN/i,
    );
    expect(statements.match(/DROP (CONSTRAINT|INDEX)/g)).toHaveLength(2);
  });

  it("gives up after 5 seconds instead of holding the shop, and leaves the session as it was", () => {
    expect(statements.startsWith("SET row_security = off;\nSET lock_timeout = '5s';")).toBe(true);
    expect(statements.endsWith("RESET lock_timeout;\nRESET row_security;")).toBe(true);
  });
});

describe("20261218000000_order_cancellations - who cancelled an order and why", () => {
  const read = (...path: string[]): string =>
    readFileSync(join(...path), "utf-8").replace(/\r\n/g, "\n");
  const sql = read(migrationsDir, "20261218000000_order_cancellations", "migration.sql");
  const schema = read(import.meta.dirname, "..", "prisma", "schema", "orders.prisma");
  const statements = sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n");

  it("has the model's columns and a forced tenant policy", () => {
    const body = /model OrderCancellation \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
    const columns = body.split("\n").flatMap((line) => {
      const field = /^\s+(\w+)\s+(?:String|Boolean|DateTime)\??(\s|$)/.exec(line);
      return field?.[1] === undefined ? [] : [/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]];
    });
    expect(columns).toHaveLength(8);
    expect([...columnsEverAddedTo("orders", "order_cancellations", sql)].sort()).toEqual(
      [...columns].sort(),
    );
    expect(statements).toContain("FORCE ROW LEVEL SECURITY;");
    expect(statements).toContain("WITH CHECK (tenant_id = current_setting('app.tenant_id', true))");
  });

  it("only adds one table: nothing that exists is changed and no data is written", () => {
    expect(statements.match(/CREATE TABLE/g)).toHaveLength(1);
    expect(statements).not.toMatch(/ALTER TABLE "orders"\."(?!order_cancellations")/);
    expect(statements).not.toMatch(/\b(UPDATE "|DELETE FROM|TRUNCATE|INSERT INTO|GRANT)\b/i);
    expect(statements).not.toMatch(/DROP (?!POLICY IF EXISTS)/);
  });
});

describe("20261219000000_order_item_discounts - what discounts took off each line", () => {
  const read = (...path: string[]): string =>
    readFileSync(join(...path), "utf-8").replace(/\r\n/g, "\n");
  const statements = (): string =>
    read(migrationsDir, "20261219000000_order_item_discounts", "migration.sql")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();

  it("adds the model's one nullable column, bounded by the line it belongs to", () => {
    const schema = read(import.meta.dirname, "..", "prisma", "schema", "orders.prisma");
    const body = /model OrderItem \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
    expect(body).toMatch(/\n\s+discountMinor\s+Int\?\s+@map\("discount_minor"\)/);
    expect(columnsEverAddedTo("orders", "order_items", statements())).toEqual(
      new Set(["discount_minor"]),
    );
    expect(statements()).toContain('ADD COLUMN "discount_minor" INTEGER,');
    expect(statements()).toContain(
      'CHECK ("discount_minor" IS NULL OR ("discount_minor" >= 0 AND "discount_minor" <= "unit_price_amount_minor"::bigint * "quantity"))',
    );
  });

  it("only adds: no other table, no data, no policy or grant", () => {
    expect(statements()).not.toMatch(/ALTER TABLE "orders"\."(?!order_items")/);
    expect(statements()).not.toMatch(
      /\b(UPDATE|DELETE|TRUNCATE|INSERT|GRANT|POLICY|DROP)\b|CREATE TABLE/i,
    );
  });

  it("gives up after 5 seconds instead of holding the shop, and leaves the session as it was", () => {
    expect(statements().startsWith("SET row_security = off;\nSET lock_timeout = '5s';")).toBe(true);
    expect(statements().endsWith("RESET lock_timeout;\nRESET row_security;")).toBe(true);
  });
});

describe("20261220000000_order_edits - what staff changed on an order", () => {
  const read = (...path: string[]): string =>
    readFileSync(join(...path), "utf-8").replace(/\r\n/g, "\n");
  const statements = (): string =>
    read(migrationsDir, "20261220000000_order_edits", "migration.sql")
      .split("\n")
      .filter((line) => !line.startsWith("--"))
      .join("\n")
      .trim();

  it("has the model's columns, its key, its index and a forced tenant policy", () => {
    const schema = read(import.meta.dirname, "..", "prisma", "schema", "orders.prisma");
    const body = /model OrderEdit \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
    const columns = body.split("\n").flatMap((line) => {
      const field = /^\s+(\w+)\s+(?:String|Json|DateTime)\??(\s|$)/.exec(line);
      return field?.[1] === undefined ? [] : [/@map\("(\w+)"\)/.exec(line)?.[1] ?? field[1]];
    });
    expect(columns).toHaveLength(8);
    expect([...columnsEverAddedTo("orders", "order_edits", statements())].sort()).toEqual(
      [...columns].sort(),
    );
    expect(statements()).toContain('PRIMARY KEY ("tenant_id", "attempt_id")');
    expect(statements()).toContain('("tenant_id", "order_id", "created_at");');
    expect(statements()).toContain('char_length("reason") BETWEEN 1 AND 500');
    expect(statements()).toContain("jsonb_typeof(\"before\") = 'object'");
    expect(statements()).toContain("jsonb_typeof(\"after\") = 'object'");
    expect(statements()).toContain("FORCE ROW LEVEL SECURITY;");
    expect(statements()).toContain(
      "WITH CHECK (tenant_id = current_setting('app.tenant_id', true))",
    );
  });

  it("only adds one table: nothing that exists is changed and no data is written", () => {
    expect(statements().match(/CREATE TABLE/g)).toHaveLength(1);
    expect(statements()).not.toMatch(/ALTER TABLE "orders"\."(?!order_edits")/);
    expect(statements()).not.toMatch(/\b(UPDATE "|DELETE FROM|TRUNCATE|INSERT INTO|GRANT)\b/i);
    expect(statements()).not.toMatch(/DROP (?!POLICY IF EXISTS)/);
  });

  it("gives up after 5 seconds instead of holding the shop, and leaves the session as it was", () => {
    expect(statements().startsWith("SET row_security = off;\nSET lock_timeout = '5s';")).toBe(true);
    expect(statements().endsWith("RESET lock_timeout;\nRESET row_security;")).toBe(true);
  });
});
