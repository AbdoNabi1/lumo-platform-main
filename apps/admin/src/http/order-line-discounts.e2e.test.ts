import { beforeEach, describe, expect, it } from "vitest";
import type { Order } from "@platform/orders";
import {
  abandonCheckout,
  completeCheckout,
  recoveryWorld,
  seedRecoveryProduct,
  unwrap,
  type RecoveryWorld,
} from "./testing/abandoned-harness";
import {
  createDraft,
  draftWorld,
  enableCashOnDelivery,
  type DraftWorld,
} from "./testing/draft-harness";
import { adminStaff, HARNESS_TENANT, operatorStaff } from "./testing/orders-harness";

/**
 * Wave 3b-2b-3: each order line keeps its own discount. The real composition, the public checkout routes and the
 * real Promotions: nothing stands in for the discount. Then the page staff refund from.
 */

beforeEach(() => {
  expect.hasAssertions();
});

interface RefundContext {
  readonly estimated: boolean;
  readonly lines: readonly { readonly name: string; readonly netMinor: number }[];
}

async function refundPageOf(world: RecoveryWorld, orderId: string) {
  const page = unwrap<RefundContext>(
    await world.staffCall("GET", "/orders/:orderId/refund-context", { params: { orderId } }),
    "refund context",
  );
  const order = unwrap<Order>(
    await world.admin.orders.getOrder(adminStaff, { tenantId: HARNESS_TENANT, orderId }),
    "order",
  );
  const totals = order.totals;
  if (totals === undefined) throw new Error("the order has no totals");
  return {
    estimated: page.estimated,
    net: Object.fromEntries(page.lines.map((line) => [line.name, line.netMinor])),
    sum: page.lines.reduce((total, line) => total + line.netMinor, 0),
    totals,
    recorded: order.items.map((item) => item.discountMinor),
  };
}

/** A live promotion, made the way the admin makes one; with `code` it needs that code at checkout. */
async function promotion(
  world: RecoveryWorld,
  input: {
    readonly percent: number;
    readonly targetRefs?: readonly string[];
    readonly code?: string;
  },
): Promise<void> {
  const { promotions, coupons } = world.admin;
  const created = unwrap<{ promotionId: string }>(
    await promotions.create(adminStaff, {
      tenantId: HARNESS_TENANT,
      name: input.code ?? "Tee sale",
      ruleType: "automatic",
      scope: input.targetRefs === undefined ? "cart" : "product",
      targetRefs: input.targetRefs ?? [],
      rewardType: "percentage",
      rewardValue: input.percent,
      stackable: false,
      priority: 0,
      startsAt: new Date("2026-01-01T00:00:00.000Z"),
      method: input.code === undefined ? "automatic" : "code",
    }),
    "create promotion",
  );
  if (input.code !== undefined) {
    unwrap(
      await coupons.create(adminStaff, {
        tenantId: HARNESS_TENANT,
        code: input.code,
        promotionRef: created.promotionId,
        multiUse: true,
      }),
      "create coupon",
    );
  }
  unwrap(
    await promotions.advance(adminStaff, {
      tenantId: HARNESS_TENANT,
      promotionId: created.promotionId,
      toStatus: "active",
    }),
    "activate",
  );
}

/** A guest buys `quantities` of the two products through the public routes; answers the order id. */
async function buy(
  world: RecoveryWorld,
  quantities: Parameters<typeof abandonCheckout>[1]["lines"],
  code?: string,
): Promise<string> {
  const sessionRef = "s-lines";
  const { checkoutSessionId } = await abandonCheckout(world, {
    sessionRef,
    lines: quantities,
    email: "guest@example.com",
  });
  const params = { checkoutSessionId };
  unwrap(
    await world.publicCall("POST", "/public/checkouts/:checkoutSessionId/shipping-selection", {
      params,
      body: { sessionRef, method: "standard" },
    }),
    "shipping method",
  );
  if (code !== undefined) {
    unwrap(
      await world.publicCall("POST", "/public/checkouts/:checkoutSessionId/discount-codes", {
        params,
        body: { sessionRef, code },
      }),
      "add code",
    );
  }
  return completeCheckout(world, checkoutSessionId, sessionRef);
}

async function shop(teeMinor: number, capMinor: number) {
  const world = recoveryWorld();
  const tee = await seedRecoveryProduct(world, "TEE", teeMinor);
  const cap = await seedRecoveryProduct(world, "CAP", capMinor);
  return { world, tee, cap };
}

describe("the refund page after a checkout with a discount", () => {
  it("20% off one of two products stays on that product's line", async () => {
    const { world, tee, cap } = await shop(50_000, 50_000);
    await promotion(world, { percent: 20, targetRefs: [tee.productId] });

    const orderId = await buy(world, [
      { product: tee, quantity: 1 },
      { product: cap, quantity: 1 },
    ]);

    const page = await refundPageOf(world, orderId);
    expect(page.totals.discountMinor).toBe(10_000);
    expect(page.net).toEqual({ "Product TEE": 40_000, "Product CAP": 50_000 });
    expect(page.estimated).toBe(false);
    expect(page.sum).toBe(page.totals.totalMinor - page.totals.shippingMinor);
    expect(page.recorded).toEqual([10_000, 0]);
  });

  it("a 10% order code is kept line by line, as Promotions worked it out", async () => {
    const { world, tee, cap } = await shop(25_000, 9_000);
    await promotion(world, { percent: 10, code: "SALE10" });

    const orderId = await buy(
      world,
      [
        { product: tee, quantity: 2 },
        { product: cap, quantity: 1 },
      ],
      "SALE10",
    );

    const page = await refundPageOf(world, orderId);
    expect(page.totals.discountMinor).toBe(5_900);
    expect(page.net).toEqual({ "Product TEE": 45_000, "Product CAP": 8_100 });
    expect(page.estimated).toBe(false);
    expect(page.sum).toBe(page.totals.totalMinor - page.totals.shippingMinor);
    expect(page.recorded).toEqual([5_000, 900]);
  });

  it("a draft order's one discount is still shared in proportion and marked as a suggestion", async () => {
    const world: DraftWorld = await draftWorld();
    await enableCashOnDelivery(world);
    const draft = await createDraft(world);
    const { orderId } = unwrap<{ orderId: string }>(
      await world.staffCall(
        "POST",
        "/draft-orders/:draftId/complete",
        { params: { draftId: draft.id }, body: { payment: "collect_on_delivery" } },
        operatorStaff,
      ),
      "complete",
    );

    const page = await refundPageOf(world, orderId);
    expect(page.totals.discountMinor).toBe(5_900);
    expect(Object.values(page.net).sort()).toEqual([45_000, 8_100].sort());
    expect(page.estimated).toBe(true);
    expect(page.recorded).toEqual([undefined, undefined]);
  });
});
