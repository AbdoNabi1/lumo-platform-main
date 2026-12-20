import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../client";
import { createTestPrismaClient } from "./index";
import { ensureRlsProbeRole } from "./rls";

/**
 * `ensureRlsProbeRole` on REAL PostgreSQL (CI only: the job `Migrations + Prisma repository integration` sets
 * `DATABASE_URL_TEST`; skipped everywhere else, so a skipped run proves nothing).
 *
 * Regression guard for the grant race: parallel `GRANT`s on the same schema/table update the same catalog ACL tuple and
 * fail with `ERROR: tuple concurrently updated` (XX000) unless the helper serializes them. The failure is
 * intermittent, so a single green run does not prove the lock; this test (12 concurrent callers on 12 separate
 * clients, hence 12 distinct connections, on the same schema and tables) fails without it with high probability, and
 * it together with a green job is the evidence.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_events" },
] as const;
const CALLERS = 12;

describe.runIf(Boolean(databaseUrl))("ensureRlsProbeRole (integration)", () => {
  // describe.runIf still collects its body when skipped, so nothing may connect (or throw) at collection time.
  const clients: Database[] = [];

  beforeAll(async () => {
    for (let i = 0; i < CALLERS; i += 1) {
      clients.push(createTestPrismaClient(databaseUrl));
    }
    // Prisma connects lazily; open every connection up front so the test body is only the concurrent grants.
    await Promise.all(clients.map((client) => client.$connect()));
  });

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.$disconnect()));
  });

  it("serializes concurrent probe-role grants on the same schema and tables (no 'tuple concurrently updated')", async () => {
    expect.hasAssertions();
    expect(clients).toHaveLength(CALLERS);

    await expect(
      Promise.all(clients.map((client) => ensureRlsProbeRole(client, TABLES))),
    ).resolves.toHaveLength(CALLERS);
  });
});
