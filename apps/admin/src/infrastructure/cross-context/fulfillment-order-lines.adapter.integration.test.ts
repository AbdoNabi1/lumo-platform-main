import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
} from "@platform/db/testing";
import { PrismaOrderRepository } from "@platform/orders";
import { OrdersTxLinesAdapter } from "./fulfillment-order-lines.adapter";

/**
 * Wave 3b-1b-2 / T1: the REAL tx-aware lines seam (`OrdersTxLinesAdapter` over `PrismaOrderRepository`) on a
 * real PostgreSQL. HONESTLY GATED on `DATABASE_URL_TEST` (CI's disposable Postgres; never Supabase). Reads run as
 * the NOBYPASSRLS probe role so the tenant policy, not the connection's superuser, decides what is visible.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_items" },
  { schema: "orders", table: "order_refund_requests" },
  { schema: "orders", table: "order_refund_request_lines" },
  { schema: "orders", table: "order_events" },
  { schema: "orders", table: "order_shipping_addresses" },
] as const;

describe.runIf(Boolean(databaseUrl))("OrdersTxLinesAdapter (integration)", () => {
  let prisma: Database;
  let adapter: OrdersTxLinesAdapter;
  let tenantA = "";
  let tenantB = "";

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await ensureRlsProbeRole(prisma, TABLES);
    adapter = new OrdersTxLinesAdapter(
      // The adapter only calls `findById`: the write-side collaborators (outbox writer, event context) are
      // never reached, and `@platform/messaging` is not a dependency of this app.
      new PrismaOrderRepository({
        prisma,
        outbox: undefined as never,
        context: undefined as never,
      }),
    );
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(() => {
    expect.hasAssertions();
    const run = crypto.randomUUID();
    tenantA = `tenant-itest-lines-a-${run}`;
    tenantB = `tenant-itest-lines-b-${run}`;
  });

  interface Seeded {
    readonly orderId: string;
    readonly lines: readonly {
      id: string;
      productRef: string;
      variantRef: string | null;
      quantity: number;
    }[];
  }

  /** Writes a complete order (row, `placed` event, address, two lines) through the given client. */
  async function seed(
    client: Pick<Database, "order" | "orderEvent" | "orderShippingAddress" | "orderItem">,
    tenantId: string,
  ): Promise<Seeded> {
    const orderId = crypto.randomUUID();
    await client.order.create({
      data: {
        id: orderId,
        tenantId,
        orderNumber: `ITEST-${orderId.slice(0, 8)}`,
        customerRef: "customer-itest",
        currency: "EGP",
      },
    });
    await client.orderEvent.create({
      data: {
        id: crypto.randomUUID(),
        tenantId,
        orderId,
        type: "placed",
        occurredAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    await client.orderShippingAddress.create({
      data: {
        orderId,
        tenantId,
        line1: "1 Main",
        city: "Cairo",
        postalCode: "11511",
        country: "EG",
      },
    });
    const lines = [
      {
        id: crypto.randomUUID(),
        productRef: crypto.randomUUID(),
        variantRef: crypto.randomUUID(),
        quantity: 3,
      },
      { id: crypto.randomUUID(), productRef: crypto.randomUUID(), variantRef: null, quantity: 2 },
    ];
    for (const line of lines) {
      await client.orderItem.create({
        data: {
          id: line.id,
          tenantId,
          orderId,
          productRef: line.productRef,
          name: "Item",
          unitPriceAmountMinor: 1000,
          quantity: line.quantity,
          variantRef: line.variantRef,
          sku: "SKU",
        },
      });
    }
    return { orderId, lines };
  }

  const factsOf = (order: Seeded) =>
    order.lines.map((line) => ({
      orderItemRef: line.id,
      productRef: line.productRef,
      variantRef: line.variantRef,
      quantity: line.quantity,
    }));

  it("reads the order's lines as authoritative facts under the tenant policy", async () => {
    const order = await seed(prisma, tenantA);

    const facts = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      adapter.linesOfInTx(order.orderId, tenantA, tx),
    );

    expect(facts).toHaveLength(2);
    expect([...(facts ?? [])].sort((a, b) => a.orderItemRef.localeCompare(b.orderItemRef))).toEqual(
      [...factsOf(order)].sort((a, b) => a.orderItemRef.localeCompare(b.orderItemRef)),
    );
  });

  it("another tenant's order answers null (never an empty list), also under that other tenant's own scope", async () => {
    const order = await seed(prisma, tenantA);

    const asB = await runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
      adapter.linesOfInTx(order.orderId, tenantB, tx),
    );
    const asBButCallerClaimsA = await runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
      adapter.linesOfInTx(order.orderId, tenantA, tx),
    );
    const missing = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      adapter.linesOfInTx(crypto.randomUUID(), tenantA, tx),
    );

    expect(asB).toBeNull();
    expect(asBButCallerClaimsA).toBeNull();
    expect(missing).toBeNull();
  });

  it("reads INSIDE the caller's transaction: rows only that transaction has written are visible (no second connection)", async () => {
    let inside: Awaited<ReturnType<typeof adapter.linesOfInTx>> = null;
    let seeded: Seeded | null = null;

    await prisma.$transaction(async (tx) => {
      seeded = await seed(tx, tenantA);
      inside = await adapter.linesOfInTx(seeded.orderId, tenantA, tx);
    });

    expect(seeded).not.toBeNull();
    expect(inside).not.toBeNull();
    expect(inside).toHaveLength(2);
    // Once committed the same facts are readable from a fresh transaction.
    const afterCommit = await prisma.$transaction((tx) =>
      adapter.linesOfInTx((seeded as unknown as Seeded).orderId, tenantA, tx),
    );
    expect(afterCommit).toHaveLength(2);
  });
});
