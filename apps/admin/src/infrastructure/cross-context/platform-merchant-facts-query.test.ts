import { describe, expect, it, vi } from "vitest";
import type { Database } from "@platform/db";
import { FIRST_ORDER_NUMBER } from "@platform/orders";
import { OWNER_ROLE_KEY, STAFF_ROLES } from "@platform/security";
import {
  FACT_KEYS,
  isMerchantId,
  type FactUnavailableReason,
  type StoreFacts,
} from "../../application/platform/merchant-facts";
import {
  FACT_STATEMENTS,
  PrismaPlatformMerchantFactsQuery,
  UnavailablePlatformMerchantFacts,
} from "./platform-merchant-facts-query";

type StatementName = keyof typeof FACT_STATEMENTS;
type Answer = readonly Record<string, unknown>[];

const MERCHANT_A = "00000000-0000-4000-8000-00000000000a";
const MERCHANT_A_UPPER = MERCHANT_A.toUpperCase();
const MERCHANT_B = "00000000-0000-4000-8000-00000000000b";
const NOW = new Date("2026-12-07T10:00:00.000Z");

/** Statement order of C4.2 (S1..S11). */
const ORDER: readonly StatementName[] = [
  "storeSettings",
  "staff",
  "lastSignIn",
  "orderCounter",
  "lastOrder",
  "products",
  "customers",
  "paymentSettings",
  "carrierSettings",
  "theme",
  "shippingZones",
];

const HAPPY: Record<StatementName, Answer> = {
  storeSettings: [{ site_type: "store", currency: "EGP", timezone: "Africa/Cairo" }],
  staff: [{ staff_count: 2 }],
  lastSignIn: [{ last_signin_at: new Date("2026-12-02T09:00:00.000Z") }],
  orderCounter: [{ last_number: 1003 }],
  lastOrder: [{ created_at: new Date("2026-12-03T10:00:00.000Z") }],
  products: [{ product_count: 3 }],
  customers: [{ customer_count: 4 }],
  paymentSettings: [{ enabled_methods: ["cod"] }],
  carrierSettings: [{ enabled_carriers: ["bosta"] }],
  theme: [{ published: true }],
  shippingZones: [{ zone_count: 2 }],
};

interface Recorded {
  readonly kind: "set_config" | "query";
  readonly sql: string;
  readonly params: readonly unknown[];
}

interface Setup {
  readonly answers?: Partial<Record<StatementName, Answer>>;
  readonly throwOn?: ReadonlySet<StatementName>;
}

function statementNameOf(sql: string): StatementName {
  const found = ORDER.find((name) => FACT_STATEMENTS[name].sql === sql);
  if (found === undefined) throw new Error(`recording client got an unknown statement: ${sql}`);
  return found;
}

function recordingDatabase(setup: Setup = {}) {
  const events: Recorded[] = [];
  const answers: Record<StatementName, Answer> = { ...HAPPY, ...setup.answers };
  const client = {
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      events.push({ kind: "set_config", sql: strings.join("?"), params: values });
      return Promise.resolve(0);
    },
    $queryRawUnsafe: (sql: string, ...values: unknown[]) => {
      events.push({ kind: "query", sql, params: values });
      const name = statementNameOf(sql);
      if (setup.throwOn?.has(name) === true) {
        return Promise.reject(new Error(`boom ${name}: secret connection detail`));
      }
      return Promise.resolve(answers[name]);
    },
  };
  const database = {
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(client),
  } as unknown as Database;
  return { database, events };
}

function build(setup: Setup = {}) {
  const { database, events } = recordingDatabase(setup);
  const logger = { error: vi.fn() };
  const query = new PrismaPlatformMerchantFactsQuery({
    prisma: database,
    clock: { now: () => NOW },
    logger,
  });
  return { query, events, logger };
}

const queriesOf = (events: readonly Recorded[]) => events.filter((e) => e.kind === "query");
const namesOf = (events: readonly Recorded[]) =>
  queriesOf(events).map((event) => statementNameOf(event.sql));
const okOf = <T>(value: T) => ({ status: "ok", value });
const unavailableOf = (reason: FactUnavailableReason) => ({ status: "unavailable", reason });

/** What the happy answers must produce. */
const HAPPY_FACTS = {
  siteType: okOf("store"),
  currency: okOf("EGP"),
  timezone: okOf("Africa/Cairo"),
  staffCount: okOf(2),
  lastStaffSignInAt: okOf("2026-12-02T09:00:00.000Z"),
  ordersPlaced: okOf(3),
  lastOrderAt: okOf("2026-12-03T10:00:00.000Z"),
  productCount: okOf(3),
  customerCount: okOf(4),
  enabledPaymentMethods: okOf(["cod"]),
  enabledCarriers: okOf(["bosta"]),
  themePublished: okOf(true),
  shippingZoneCount: okOf(2),
};

describe("PrismaPlatformMerchantFactsQuery (recording TransactionClient)", () => {
  it("Q1: runs one scoped transaction per statement in C4.2 order and returns 13 ok facts", async () => {
    expect.hasAssertions();
    const { query, events } = build();
    const facts = await query.read(MERCHANT_A);

    expect(events.map((event) => event.kind)).toEqual(ORDER.flatMap(() => ["set_config", "query"]));
    expect(namesOf(events)).toEqual(ORDER);
    for (const event of events.filter((e) => e.kind === "set_config")) {
      expect(event.sql).toContain("set_config('app.tenant_id'");
      expect(event.params).toEqual([MERCHANT_A]);
    }
    expect(Object.keys(facts)).toHaveLength(13);
    expect(facts).toEqual(HAPPY_FACTS);
  });

  it.each(ORDER)('Q2: %s carries "tenant_id" = $1 for every alias', (name) => {
    expect.hasAssertions();
    const statement = FACT_STATEMENTS[name];
    expect(statement.aliases.length).toBeGreaterThan(0);
    for (const alias of statement.aliases) {
      expect(statement.sql, `${name}: alias ${alias}`).toMatch(
        new RegExp(`\\b${alias}\\."tenant_id" = \\$1`),
      );
    }
  });

  it("Q2: the multi-alias statements declare all their aliases", () => {
    expect.hasAssertions();
    expect(FACT_STATEMENTS.staff.aliases).toEqual(["p", "pc", "ra"]);
    expect(FACT_STATEMENTS.lastSignIn.aliases).toEqual(["s", "p", "pc"]);
    expect(FACT_STATEMENTS.lastOrder.aliases).toEqual(["o", "c"]);
  });

  it.each(ORDER)("Q3: %s bind array matches its placeholders", (name) => {
    expect.hasAssertions();
    const statement = FACT_STATEMENTS[name];
    const params = statement.params(MERCHANT_A, NOW);
    const used = [...statement.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    const highest = Math.max(...used);
    expect(highest).toBe(params.length);
    for (let k = 1; k <= highest; k += 1) expect(used).toContain(k);
    expect(params[0]).toBe(MERCHANT_A);
  });

  it("Q3: staff and last-sign-in binds are exactly the contract's values", () => {
    expect.hasAssertions();
    expect(FACT_STATEMENTS.staff.params(MERCHANT_A, NOW)).toEqual([
      MERCHANT_A,
      "staff:%",
      ["platform-admin", "admin", "operator", "viewer"],
      "2026-12-07T10:00:00.000Z",
    ]);
    expect(FACT_STATEMENTS.lastSignIn.params(MERCHANT_A, NOW)).toEqual([MERCHANT_A, "staff:%"]);
  });

  it("Q4: the merchant id is bound, never interpolated, and the SQL text never varies", async () => {
    expect.hasAssertions();
    const first = build();
    await first.query.read(MERCHANT_A);
    const second = build();
    await second.query.read(MERCHANT_B);

    expect(queriesOf(first.events).map((e) => e.sql)).toEqual(
      queriesOf(second.events).map((e) => e.sql),
    );
    for (const event of queriesOf(first.events)) {
      expect(typeof event.sql).toBe("string");
      expect(event.sql).not.toContain(MERCHANT_A);
      expect(event.sql).not.toContain("${");
      expect(event.sql).not.toContain(";");
      expect(event.sql.replaceAll("'active'", "")).not.toContain("'");
      expect(event.params[0]).toBe(MERCHANT_A);
    }
    for (const event of queriesOf(second.events)) expect(event.params[0]).toBe(MERCHANT_B);
  });

  it.each([
    "x'; DROP TABLE a;--",
    "tenant-local",
    "",
    "00000000-0000-4000-8000-00000000000A ",
    " 00000000-0000-4000-8000-00000000000a",
    "00000000-0000-4000-8000-00000000000a\n",
    "../etc",
  ])("Q5: refuses the malformed id %j before any database event", async (probe) => {
    expect.hasAssertions();
    const { query, events, logger } = build();
    await expect(query.read(probe)).rejects.toMatchObject({ code: "VALIDATION" });
    expect(events).toHaveLength(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("Q5: an upper-case id is accepted, lower-cased once, and bound and scoped as lower-case", async () => {
    expect.hasAssertions();
    expect(MERCHANT_A_UPPER).not.toBe(MERCHANT_A);
    expect(isMerchantId(MERCHANT_A_UPPER)).toBe(true);

    const upper = build();
    const lower = build();
    const fromUpper = await upper.query.read(MERCHANT_A_UPPER);
    const fromLower = await lower.query.read(MERCHANT_A);

    const scopes = upper.events.filter((e) => e.kind === "set_config");
    expect(scopes).toHaveLength(ORDER.length);
    for (const event of scopes) expect(event.params).toEqual([MERCHANT_A]);
    for (const event of queriesOf(upper.events)) expect(event.params[0]).toBe(MERCHANT_A);
    expect(fromUpper).toEqual(fromLower);
    expect(upper.events).toEqual(lower.events);
  });

  it("Q5: logs carry the lower-case id", async () => {
    expect.hasAssertions();
    const { query, logger } = build({ throwOn: new Set<StatementName>(["products"]) });
    await query.read(MERCHANT_A_UPPER);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ merchantId: MERCHANT_A }),
    );
  });

  it("Q6: no counter row gives 0 orders and no last order, and the order statement never runs", async () => {
    expect.hasAssertions();
    const { query, events } = build({ answers: { orderCounter: [] } });
    const facts = await query.read(MERCHANT_A);
    expect(facts.ordersPlaced).toEqual(okOf(0));
    expect(facts.lastOrderAt).toEqual(okOf(null));
    expect(namesOf(events)).not.toContain("lastOrder");
    expect(events.some((e) => e.sql.includes('"orders"."orders"'))).toBe(false);
  });

  it("Q7: the counter boundary is derived from FIRST_ORDER_NUMBER", () => {
    expect.hasAssertions();
    expect(FIRST_ORDER_NUMBER).toBe(1001);
  });

  it.each([
    { last: 1000, placed: 0, runs: false },
    { last: 1001, placed: 1, runs: true },
    { last: 1042, placed: 42, runs: true },
    { last: 1042n, placed: 42, runs: true },
    { last: "1042", placed: 42, runs: true },
  ])("Q7: counter $last gives ordersPlaced $placed (last-order read: $runs)", async (row) => {
    expect.hasAssertions();
    const { query, events, logger } = build({
      answers: { orderCounter: [{ last_number: row.last }] },
    });
    const facts = await query.read(MERCHANT_A);
    expect(facts.ordersPlaced).toEqual(okOf(row.placed));
    expect(namesOf(events).includes("lastOrder")).toBe(row.runs);
    if (!row.runs) expect(facts.lastOrderAt).toEqual(okOf(null));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([5, "abc", 1000.5, 999, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 2, null])(
    "Q7: counter %j is out of range: both facts unavailable, one error log, never zero",
    async (corrupt) => {
      expect.hasAssertions();
      const { query, events, logger } = build({
        answers: { orderCounter: [{ last_number: corrupt }] },
      });
      const facts = await query.read(MERCHANT_A);
      expect(facts.ordersPlaced).toEqual(unavailableOf("read_failed"));
      expect(facts.lastOrderAt).toEqual(unavailableOf("read_failed"));
      expect(namesOf(events)).not.toContain("lastOrder");
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith("platform merchant facts inconsistent", {
        merchantId: MERCHANT_A,
        fact: "ordersPlaced",
        error: "order counter out of range",
      });
      expect(facts.productCount).toEqual(okOf(3));
    },
  );

  it("Q8: a counter that says orders exist without the numbered order makes lastOrderAt unavailable", async () => {
    expect.hasAssertions();
    const { query, logger } = build({
      answers: { orderCounter: [{ last_number: 1003 }], lastOrder: [] },
    });
    const facts = await query.read(MERCHANT_A);
    expect(facts.ordersPlaced).toEqual(okOf(3));
    expect(facts.lastOrderAt).toEqual(unavailableOf("read_failed"));
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ merchantId: MERCHANT_A, fact: "lastOrderAt" }),
    );
  });

  it.each([
    new Date("2026-12-01T08:30:00.000Z"),
    "2026-12-01 08:30:00",
    "2026-12-01T08:30:00.000Z",
  ])("Q9: last order created_at %j becomes the UTC ISO string", async (createdAt) => {
    expect.hasAssertions();
    const { query } = build({ answers: { lastOrder: [{ created_at: createdAt }] } });
    const facts = await query.read(MERCHANT_A);
    expect(facts.lastOrderAt).toEqual(okOf("2026-12-01T08:30:00.000Z"));
  });

  it("Q9: an unparseable created_at is unavailable, not a made-up date", async () => {
    expect.hasAssertions();
    const { query, logger } = build({ answers: { lastOrder: [{ created_at: "not a date" }] } });
    const facts = await query.read(MERCHANT_A);
    expect(facts.lastOrderAt).toEqual(unavailableOf("read_failed"));
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("Q10: no store_settings row makes the three settings facts not_configured", async () => {
    expect.hasAssertions();
    const { query } = build({ answers: { storeSettings: [] } });
    const facts = await query.read(MERCHANT_A);
    expect(facts.siteType).toEqual(unavailableOf("not_configured"));
    expect(facts.currency).toEqual(unavailableOf("not_configured"));
    expect(facts.timezone).toEqual(unavailableOf("not_configured"));
    expect(facts).toMatchObject({
      staffCount: okOf(2),
      ordersPlaced: okOf(3),
      productCount: okOf(3),
      enabledPaymentMethods: okOf(["cod"]),
    });
  });

  it("Q11: an unknown site_type is unavailable while currency and timezone stay ok", async () => {
    expect.hasAssertions();
    const { query } = build({
      answers: {
        storeSettings: [{ site_type: "weird", currency: "EGP", timezone: "Africa/Cairo" }],
      },
    });
    const facts = await query.read(MERCHANT_A);
    expect(facts.siteType).toEqual(unavailableOf("read_failed"));
    expect(facts.currency).toEqual(okOf("EGP"));
    expect(facts.timezone).toEqual(okOf("Africa/Cairo"));
  });

  it("Q11: lead_site is accepted", async () => {
    expect.hasAssertions();
    const { query } = build({
      answers: { storeSettings: [{ site_type: "lead_site", currency: "USD", timezone: "UTC" }] },
    });
    const facts = await query.read(MERCHANT_A);
    expect(facts.siteType).toEqual(okOf("lead_site"));
    expect(facts.currency).toEqual(okOf("USD"));
  });

  it("Q12: payment methods — no row is not_configured, rows map, a NULL array is []", async () => {
    expect.hasAssertions();
    const none = await build({ answers: { paymentSettings: [] } }).query.read(MERCHANT_A);
    expect(none.enabledPaymentMethods).toEqual(unavailableOf("not_configured"));
    const two = await build({
      answers: { paymentSettings: [{ enabled_methods: ["cod", "paymob_card"] }] },
    }).query.read(MERCHANT_A);
    expect(two.enabledPaymentMethods).toEqual(okOf(["cod", "paymob_card"]));
    const nullArray = await build({
      answers: { paymentSettings: [{ enabled_methods: null }] },
    }).query.read(MERCHANT_A);
    expect(nullArray.enabledPaymentMethods).toEqual(okOf([]));
  });

  it("Q13: carriers — no row is ok [], a row maps", async () => {
    expect.hasAssertions();
    const none = await build({ answers: { carrierSettings: [] } }).query.read(MERCHANT_A);
    expect(none.enabledCarriers).toEqual(okOf([]));
    const one = await build({
      answers: { carrierSettings: [{ enabled_carriers: ["bosta"] }] },
    }).query.read(MERCHANT_A);
    expect(one.enabledCarriers).toEqual(okOf(["bosta"]));
  });

  it("Q14: theme — no row is false, published true/false map", async () => {
    expect.hasAssertions();
    const none = await build({ answers: { theme: [] } }).query.read(MERCHANT_A);
    expect(none.themePublished).toEqual(okOf(false));
    const published = await build({ answers: { theme: [{ published: true }] } }).query.read(
      MERCHANT_A,
    );
    expect(published.themePublished).toEqual(okOf(true));
    const draft = await build({ answers: { theme: [{ published: false }] } }).query.read(
      MERCHANT_A,
    );
    expect(draft.themePublished).toEqual(okOf(false));
  });

  it("Q15: a NULL last sign-in is ok null (not unavailable); a Date becomes ISO", async () => {
    expect.hasAssertions();
    const none = await build({ answers: { lastSignIn: [{ last_signin_at: null }] } }).query.read(
      MERCHANT_A,
    );
    expect(none.lastStaffSignInAt).toEqual(okOf(null));
    const dated = await build({
      answers: { lastSignIn: [{ last_signin_at: new Date("2026-11-30T07:00:00.000Z") }] },
    }).query.read(MERCHANT_A);
    expect(dated.lastStaffSignInAt).toEqual(okOf("2026-11-30T07:00:00.000Z"));
    const naive = await build({
      answers: { lastSignIn: [{ last_signin_at: "2026-11-30 07:00:00" }] },
    }).query.read(MERCHANT_A);
    expect(naive.lastStaffSignInAt).toEqual(okOf("2026-11-30T07:00:00.000Z"));
  });

  it("Q16: bigint and number counts both map to numbers", async () => {
    expect.hasAssertions();
    const { query } = build({
      answers: {
        staff: [{ staff_count: 5n }],
        products: [{ product_count: 5n }],
        customers: [{ customer_count: 5 }],
        shippingZones: [{ zone_count: 5n }],
      },
    });
    const facts = await query.read(MERCHANT_A);
    expect(facts.staffCount).toEqual(okOf(5));
    expect(facts.productCount).toEqual(okOf(5));
    expect(facts.customerCount).toEqual(okOf(5));
    expect(facts.shippingZoneCount).toEqual(okOf(5));
  });

  it("Q16: a count that is not a non-negative integer is unavailable, never reported", async () => {
    expect.hasAssertions();
    const { query, logger } = build({
      answers: { products: [{ product_count: -1 }], customers: [{ customer_count: "x" }] },
    });
    const facts = await query.read(MERCHANT_A);
    expect(facts.productCount).toEqual(unavailableOf("read_failed"));
    expect(facts.customerCount).toEqual(unavailableOf("read_failed"));
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it("Q17: one failing statement makes only its fact unavailable and the read still resolves", async () => {
    expect.hasAssertions();
    const { query, logger, events } = build({ throwOn: new Set<StatementName>(["products"]) });
    const facts = await query.read(MERCHANT_A);
    expect(facts.productCount).toEqual(unavailableOf("read_failed"));
    expect({ ...facts, productCount: undefined }).toEqual({
      ...HAPPY_FACTS,
      productCount: undefined,
    });
    expect(namesOf(events)).toEqual(ORDER);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      "platform merchant fact read failed",
      expect.objectContaining({ merchantId: MERCHANT_A, fact: "productCount" }),
    );
    expect(JSON.stringify(facts)).not.toContain("secret connection detail");
  });

  it.each(ORDER)("Q17: a throw in %s never fails the read and leaves 13 facts", async (name) => {
    expect.hasAssertions();
    const { query, logger } = build({ throwOn: new Set<StatementName>([name]) });
    const facts = await query.read(MERCHANT_A);
    expect(Object.keys(facts)).toHaveLength(13);
    expect(logger.error).toHaveBeenCalledTimes(1);
    const unavailable = Object.values(facts).filter((f) => f.status === "unavailable");
    expect(unavailable.length).toBeGreaterThan(0);
    for (const fact of unavailable) expect(fact).toEqual(unavailableOf("read_failed"));
  });

  it("Q18: a throw in the settings statement fails exactly its three facts", async () => {
    expect.hasAssertions();
    const { query } = build({ throwOn: new Set<StatementName>(["storeSettings"]) });
    const facts = await query.read(MERCHANT_A);
    expect(facts.siteType).toEqual(unavailableOf("read_failed"));
    expect(facts.currency).toEqual(unavailableOf("read_failed"));
    expect(facts.timezone).toEqual(unavailableOf("read_failed"));
    expect({ ...facts, siteType: 0, currency: 0, timezone: 0 }).toEqual({
      ...HAPPY_FACTS,
      siteType: 0,
      currency: 0,
      timezone: 0,
    });
  });

  it("Q19: a throw in the counter fails both order facts and skips the order statement", async () => {
    expect.hasAssertions();
    const { query, events } = build({ throwOn: new Set<StatementName>(["orderCounter"]) });
    const facts = await query.read(MERCHANT_A);
    expect(facts.ordersPlaced).toEqual(unavailableOf("read_failed"));
    expect(facts.lastOrderAt).toEqual(unavailableOf("read_failed"));
    expect(namesOf(events)).not.toContain("lastOrder");
    expect(facts.productCount).toEqual(okOf(3));
  });

  it("Q19: a throw in the last-order statement leaves ordersPlaced ok", async () => {
    expect.hasAssertions();
    const { query } = build({ throwOn: new Set<StatementName>(["lastOrder"]) });
    const facts = await query.read(MERCHANT_A);
    expect(facts.ordersPlaced).toEqual(okOf(3));
    expect(facts.lastOrderAt).toEqual(unavailableOf("read_failed"));
  });

  it("Q20: no statement selects a credential, an email, a wildcard or a customer/order row", () => {
    expect.hasAssertions();
    for (const name of ORDER) {
      // The S9 TABLE is `merchant_carrier_settings`; the sealed COLUMN `carrier_settings` is what
      // must never be selected (C4.4 Q20 spells the column, the table name is not a read of it).
      const sql = FACT_STATEMENTS[name].sql.replaceAll("merchant_carrier_settings", "<table>");
      for (const forbidden of [
        "provider_settings",
        "carrier_settings",
        "password_hash",
        " email",
        "SELECT *",
        ".*",
      ]) {
        expect(sql, `${name} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }
    expect(FACT_STATEMENTS.paymentSettings.sql).toContain('m."enabled_methods"');
    expect(FACT_STATEMENTS.carrierSettings.sql).toContain('m."enabled_carriers"');
  });

  it("Q21: FACT_KEYS equals the keys of a read result", async () => {
    expect.hasAssertions();
    const facts: StoreFacts = await build().query.read(MERCHANT_A);
    expect(new Set(Object.keys(facts))).toEqual(new Set(FACT_KEYS));
    expect(FACT_KEYS).toHaveLength(13);
  });

  it("Q23: role keys are bound from Security, not inlined", () => {
    expect.hasAssertions();
    expect(FACT_STATEMENTS.staff.params(MERCHANT_A, NOW)[2]).toEqual([
      OWNER_ROLE_KEY,
      ...STAFF_ROLES,
    ]);
    expect(FACT_STATEMENTS.staff.sql).not.toContain(OWNER_ROLE_KEY);
  });

  it("the SQL module is sequential: one scoped transaction per statement, none overlapping", async () => {
    expect.hasAssertions();
    const log: string[] = [];
    let open = 0;
    let overlapped = false;
    const client = {
      $executeRaw: () => {
        open += 1;
        if (open > 1) overlapped = true;
        log.push("begin");
        return Promise.resolve(0);
      },
      $queryRawUnsafe: (sql: string) => {
        log.push("query");
        return Promise.resolve(HAPPY[statementNameOf(sql)]).finally(() => {
          open -= 1;
        });
      },
    };
    const database = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    } as unknown as Database;
    await new PrismaPlatformMerchantFactsQuery({
      prisma: database,
      clock: { now: () => NOW },
      logger: { error: vi.fn() },
    }).read(MERCHANT_A);
    expect(overlapped).toBe(false);
    expect(log).toEqual(ORDER.flatMap(() => ["begin", "query"]));
  });
});

describe("UnavailablePlatformMerchantFacts", () => {
  it("Q22: every one of the 13 facts is unavailable/not_configured, never zero", async () => {
    expect.hasAssertions();
    const facts = await new UnavailablePlatformMerchantFacts().read(MERCHANT_A);
    expect(Object.keys(facts).sort()).toEqual([...FACT_KEYS].sort());
    for (const key of FACT_KEYS) expect(facts[key]).toEqual(unavailableOf("not_configured"));
  });

  it("Q22: an invalid id still rejects with ValidationError", async () => {
    expect.hasAssertions();
    await expect(new UnavailablePlatformMerchantFacts().read("tenant-local")).rejects.toMatchObject(
      {
        code: "VALIDATION",
      },
    );
    await expect(new UnavailablePlatformMerchantFacts().read("")).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("Q22: an upper-case valid id is accepted", async () => {
    expect.hasAssertions();
    const facts = await new UnavailablePlatformMerchantFacts().read(MERCHANT_A_UPPER);
    expect(Object.keys(facts)).toHaveLength(13);
  });
});
