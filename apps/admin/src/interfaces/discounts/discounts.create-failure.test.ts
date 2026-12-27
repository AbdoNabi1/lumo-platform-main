import type { Principal } from "@platform/contracts";
import { wireCoupons, type CouponsController } from "@platform/coupons";
import { createTestPrismaClient } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wirePromotions, type PromotionsController } from "@platform/promotions";
import { afterAll, describe, expect, it } from "vitest";
import type { AdminGuard } from "../admin-guard";
import type { AdminResponse } from "../admin-response";
import { discountInputSchema } from "./discount-input";
import { DiscountsAdminController } from "./discounts.admin-controller";

/**
 * A discount is stored in three steps (promotion, code, activation) in two modules, with no
 * transaction around them. What a failure leaves behind must not keep the code.
 *
 *   DATABASE_URL_TEST=postgresql://lumo:***@localhost:5432/lumo_test pnpm --filter @platform/admin test
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const principal = { id: "staff-1", kind: "staff", roles: ["admin"] } as unknown as Principal;
const input = discountInputSchema.parse({
  type: "amount_off_order",
  method: "code",
  code: "SAVE10",
  value: { kind: "percentage", amount: 10 },
  minimumRequirement: { kind: "none" },
  customerEligibility: { kind: "all" },
  oncePerCustomer: false,
  combinesWith: { product: false, order: false, shipping: false },
  startsAt: "2026-01-01T00:00:00.000Z",
});

type Advance = PromotionsController["advance"];

/** The controller over `real`, with `advance` to "active" replaced. */
function activating(real: PromotionsController, activate: Advance): PromotionsController {
  const wrapped = Object.create(real) as PromotionsController;
  wrapped.advance = (request) =>
    request.toStatus === "active" ? activate(request) : real.advance(request);
  return wrapped;
}

const stores = [
  { store: "in memory", url: undefined },
  ...(databaseUrl === undefined ? [] : [{ store: "on Postgres", url: databaseUrl }]),
];

describe.each(stores)("a discount code and a creation that fails ($store)", ({ url }) => {
  const prisma = url === undefined ? undefined : createTestPrismaClient(url);
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  function setup() {
    const tenantId = `tenant-discounts-${crypto.randomUUID().slice(0, 8)}`;
    const deps = {
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => crypto.randomUUID() },
      clock: { now: () => new Date("2026-06-01T00:00:00.000Z") },
      ...(prisma === undefined ? {} : { prisma }),
    };
    const { promotions } = wirePromotions(deps);
    const { coupons } = wireCoupons(deps);
    const admin = (over: { promotions?: PromotionsController; coupons?: CouponsController } = {}) =>
      new DiscountsAdminController({
        promotions: over.promotions ?? promotions,
        coupons: over.coupons ?? coupons,
        guard: { ensure: async () => undefined } as unknown as AdminGuard,
        clock: deps.clock,
      });
    const create = (controller = admin()) => controller.create(principal, { tenantId, input });
    const statuses = async () => {
      const page = await promotions.listForAdmin({ tenantId, view: "all" });
      return (page.body as { items: { status: { value: string } }[] }).items.map(
        (item) => item.status.value,
      );
    };
    return { tenantId, promotions, coupons, admin, create, statuses };
  }

  const idOf = (response: AdminResponse) => (response.body as { id: string }).id;

  it("is free again when the activation is refused", async () => {
    const { promotions, admin, create, statuses } = setup();
    const refusing = activating(promotions, async () => ({ status: 409, body: { code: "NO" } }));

    expect((await create(admin({ promotions: refusing }))).status).toBe(409);

    // Archived: gone from the list.
    expect(await statuses()).toEqual([]);
    expect((await create()).status).toBe(201);
  });

  it("is free again when the activation throws before it writes", async () => {
    const { promotions, admin, create, statuses } = setup();
    const failing = activating(promotions, async () => {
      throw new Error("lost");
    });

    await expect(create(admin({ promotions: failing }))).rejects.toThrow("lost");

    // Archived: gone from the list.
    expect(await statuses()).toEqual([]);
    expect((await create()).status).toBe(201);
  });

  it("is free again when storing the code throws", async () => {
    const { coupons, admin, create, statuses } = setup();
    const failing = Object.create(coupons) as CouponsController;
    failing.create = async () => {
      throw new Error("lost");
    };

    await expect(create(admin({ coupons: failing }))).rejects.toThrow("lost");

    // Archived: gone from the list.
    expect(await statuses()).toEqual([]);
    expect((await create()).status).toBe(201);
  });

  it("stays with a discount whose activation was written although its reply was lost", async () => {
    const { promotions, admin, create, statuses } = setup();
    const unheard = activating(promotions, async (request) => {
      await promotions.advance(request);
      throw new Error("lost");
    });

    const response = await create(admin({ promotions: unheard }));

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ code: "SAVE10", status: "active" });
    expect(await statuses()).toEqual(["active"]);
    expect((await create()).status).toBe(422);
  });

  it("is free again once a draft that was never activated is deleted", async () => {
    const { tenantId, promotions, coupons, admin, create } = setup();
    // What the old code left behind: a draft stored with version 0, and its code.
    const draft = await promotions.create({
      tenantId,
      method: "code",
      name: "SAVE10",
      ruleType: "automatic",
      scope: "cart",
      targetRefs: [],
      rewardType: "percentage",
      rewardValue: 10,
      stackable: false,
      priority: 0,
      startsAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const { promotionId } = draft.body as { promotionId: string };
    await coupons.create({ tenantId, code: "SAVE10", promotionRef: promotionId, multiUse: true });
    await prisma?.promotion.updateMany({
      where: { id: promotionId, tenantId },
      data: { version: 0 },
    });
    expect((await create()).status).toBe(422);

    expect((await admin().remove(principal, { tenantId, discountId: promotionId })).status).toBe(
      200,
    );

    const again = await create();
    expect(again.status).toBe(201);
    expect(idOf(again)).not.toBe(promotionId);
  });

  it("stays taken by a deleted discount that had run", async () => {
    const { tenantId, admin, create } = setup();
    const created = await create();

    await admin().remove(principal, { tenantId, discountId: idOf(created) });

    expect((await create()).status).toBe(422);
  });
});
