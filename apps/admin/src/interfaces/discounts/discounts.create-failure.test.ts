import type { Principal } from "@platform/contracts";
import { wireCoupons, type Coupon, type CouponsController } from "@platform/coupons";
import { createTestPrismaClient } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wirePromotions, type PromotionsController } from "@platform/promotions";
import { ConcurrencyError, logger } from "@platform/utils";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminGuard } from "../admin-guard";
import type { AdminResponse } from "../admin-response";
import { discountInputSchema } from "./discount-input";
import { DiscountsAdminController } from "./discounts.admin-controller";

/**
 * A discount is stored in three steps (promotion, code, activation) in two modules, with no
 * transaction around them. A code is given back only by a discount that was archived while still a
 * draft: it never ran and never will.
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

/** `real` with some of its methods replaced. */
function over<T extends object>(real: T, changes: Partial<T>): T {
  return Object.assign(Object.create(real) as T, changes);
}

/** The controller over `real`, with `advance` to "active" replaced. */
function activating(real: PromotionsController, activate: Advance): PromotionsController {
  return over(real, {
    advance: (request) =>
      request.toStatus === "active" ? activate(request) : real.advance(request),
  } as Partial<PromotionsController>);
}

const refused: Advance = async () => ({ status: 409, body: { code: "NO" } });

const stores = [
  { store: "in memory", url: undefined },
  ...(databaseUrl === undefined ? [] : [{ store: "on Postgres", url: databaseUrl }]),
];

describe.each(stores)("a discount code and a creation that fails ($store)", ({ url }) => {
  const prisma = url === undefined ? undefined : createTestPrismaClient(url);
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    logged.mockRestore();
  });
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
    const admin = (
      replaced: { promotions?: PromotionsController; coupons?: CouponsController } = {},
    ) =>
      new DiscountsAdminController({
        promotions: replaced.promotions ?? promotions,
        coupons: replaced.coupons ?? coupons,
        guard: { ensure: async () => undefined } as unknown as AdminGuard,
        clock: deps.clock,
      });
    const create = (controller = admin()) => controller.create(principal, { tenantId, input });
    const remove = (discountId: string, controller = admin()) =>
      controller.remove(principal, { tenantId, discountId });
    const statuses = async () => {
      const page = await promotions.listForAdmin({ tenantId, view: "all" });
      return (page.body as { items: { status: { value: string } }[] }).items.map(
        (item) => item.status.value,
      );
    };
    const couponsOf = async (promotionId: string) => {
      const found = await coupons.listByPromotionRefs({ tenantId, promotionRefs: [promotionId] });
      return (found.body as { items: Coupon[] }).items
        .map((coupon) => ({ code: coupon.code.value, status: coupon.status.value }))
        .sort((a, b) => a.code.localeCompare(b.code));
    };
    /** A discount that stopped after its code: a draft holding SAVE10. */
    const draft = async () => {
      const created = await promotions.create({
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
      const { promotionId } = created.body as { promotionId: string };
      await coupons.create({ tenantId, code: "SAVE10", promotionRef: promotionId, multiUse: true });
      return promotionId;
    };
    const usage = async (code: string) => {
      const found = await coupons.getByCode({ tenantId, code });
      return (found.body as Coupon).usageCount;
    };
    const redeem = () =>
      coupons.redeem({
        tenantId,
        code: "SAVE10",
        customerRef: "customer-1",
        idempotencyKey: "order-1",
      });
    /** Coupons where the first `times` retirements find their new value already taken. */
    const collidingCoupons = (times: number) => {
      const tried: string[] = [];
      const wrapped = over(coupons, {
        retire: async (request: Parameters<CouponsController["retire"]>[0]) => {
          tried.push(request.code);
          if (tried.length <= times) {
            await coupons.create({
              tenantId,
              code: request.code,
              promotionRef: crypto.randomUUID(),
              multiUse: true,
            });
          }
          return coupons.retire(request);
        },
      } as Partial<CouponsController>);
      return { coupons: wrapped, tried };
    };
    return {
      tenantId,
      promotions,
      coupons,
      admin,
      create,
      remove,
      statuses,
      couponsOf,
      draft,
      collidingCoupons,
      usage,
      redeem,
    };
  }

  const idOf = (response: AdminResponse) => (response.body as { id: string }).id;

  it("is free again when the activation is refused", async () => {
    const { promotions, admin, create, statuses } = setup();
    const refusing = activating(promotions, refused);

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

    expect(await statuses()).toEqual([]);
    expect((await create()).status).toBe(201);
  });

  it("is free again when storing the code throws", async () => {
    const { coupons, admin, create, statuses } = setup();
    const failing = over(coupons, {
      create: async () => {
        throw new Error("lost");
      },
    } as Partial<CouponsController>);

    await expect(create(admin({ coupons: failing }))).rejects.toThrow("lost");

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

  it("goes to the discount that is activated while a failed creation is taken back", async () => {
    const { tenantId, promotions, admin, create, statuses, couponsOf } = setup();
    let promotionId = "";
    const racing = over(promotions, {
      advance: async (request: Parameters<Advance>[0]) => {
        if (request.toStatus === "active") return { status: 409, body: { code: "NO" } };
        ({ promotionId } = request);
        await promotions.advance({ tenantId, promotionId, toStatus: "active" });
        return promotions.advance(request);
      },
    } as Partial<PromotionsController>);

    const response = await create(admin({ promotions: racing }));

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ code: "SAVE10", status: "active" });
    expect(await statuses()).toEqual(["active"]);
    expect(await couponsOf(promotionId)).toEqual([{ code: "SAVE10", status: "active" }]);
  });

  it("leaves a discount that was paused before the recovery read as it is", async () => {
    const { tenantId, promotions, admin, create, statuses, couponsOf } = setup();
    let promotionId = "";
    const unheard = activating(promotions, async (request) => {
      ({ promotionId } = request);
      await promotions.advance(request);
      await promotions.advance({ tenantId, promotionId, toStatus: "paused" });
      throw new Error("lost");
    });

    await expect(create(admin({ promotions: unheard }))).rejects.toThrow("lost");

    expect(await statuses()).toEqual(["paused"]);
    expect(await couponsOf(promotionId)).toEqual([{ code: "SAVE10", status: "active" }]);
  });

  it("is not touched when the failed creation cannot be archived, and freed by deleting", async () => {
    const { promotions, admin, create, remove, statuses, couponsOf } = setup();
    let promotionId = "";
    const stuck = over(promotions, {
      advance: async (request: Parameters<Advance>[0]) => {
        ({ promotionId } = request);
        if (request.toStatus === "archived") throw new Error("lost");
        return { status: 409, body: { code: "NO" } };
      },
    } as Partial<PromotionsController>);

    expect((await create(admin({ promotions: stuck }))).status).toBe(409);

    expect(await statuses()).toEqual(["draft"]);
    expect(await couponsOf(promotionId)).toEqual([{ code: "SAVE10", status: "active" }]);
    expect((await remove(promotionId)).status).toBe(200);
    expect((await create()).status).toBe(201);
  });

  it("is free again once a draft that was never activated is deleted", async () => {
    const { tenantId, create, remove, draft, couponsOf } = setup();
    // What the old code left behind: a draft stored with version 0, and its code.
    const promotionId = await draft();
    await prisma?.promotion.updateMany({
      where: { id: promotionId, tenantId },
      data: { version: 0 },
    });
    expect((await create()).status).toBe(422);

    expect((await remove(promotionId)).status).toBe(200);

    expect(await couponsOf(promotionId)).toEqual([
      { code: expect.stringMatching(/^VOID-[0-9A-F]{27}$/), status: "disabled" },
    ]);
    const again = await create();
    expect(again.status).toBe(201);
    expect(idOf(again)).not.toBe(promotionId);
  });

  it("is not taken from a draft that is activated while its delete runs", async () => {
    const { tenantId, promotions, admin, remove, statuses, draft, couponsOf } = setup();
    const promotionId = await draft();
    const racing = over(promotions, {
      advance: async (request: Parameters<Advance>[0]) => {
        await promotions.advance({ tenantId, promotionId, toStatus: "active" });
        return promotions.advance(request);
      },
    } as Partial<PromotionsController>);

    const response = await remove(promotionId, admin({ promotions: racing }));

    expect(response.status).toBe(409);
    expect(await statuses()).toEqual(["active"]);
    expect(await couponsOf(promotionId)).toEqual([{ code: "SAVE10", status: "active" }]);
  });

  it("stays taken by a deleted discount that had run", async () => {
    const { create, remove } = setup();
    const created = await create();

    await remove(idOf(created));

    expect((await create()).status).toBe(422);
  });

  it.each(["paused", "cancelled"] as const)(
    "stays taken by a deleted discount that was %s after it ran",
    async (toStatus) => {
      const { tenantId, promotions, create, remove, statuses, couponsOf } = setup();
      const discountId = idOf(await create());
      await promotions.advance({ tenantId, promotionId: discountId, toStatus });

      expect((await remove(discountId)).status).toBe(200);

      expect(await statuses()).toEqual([]);
      expect(await couponsOf(discountId)).toEqual([{ code: "SAVE10", status: "disabled" }]);
      expect((await create()).status).toBe(422);
    },
  );

  it("stays taken by a draft whose code was already redeemed", async () => {
    const { tenantId, coupons, create, remove, draft } = setup();
    const promotionId = await draft();
    const redeemed = await coupons.redeem({
      tenantId,
      code: "SAVE10",
      customerRef: "customer-1",
      idempotencyKey: "order-1",
    });
    expect(redeemed.status).toBe(200);

    expect((await remove(promotionId)).status).toBe(200);

    expect((await create()).status).toBe(422);
  });

  it("frees no code of a discount that two coupons point at", async () => {
    const { tenantId, coupons, remove, draft, couponsOf } = setup();
    const promotionId = await draft();
    await coupons.create({ tenantId, code: "OTHER", promotionRef: promotionId, multiUse: true });

    expect((await remove(promotionId)).status).toBe(200);

    expect((await couponsOf(promotionId)).map((coupon) => coupon.code)).toEqual([
      "OTHER",
      "SAVE10",
    ]);
  });

  it("keeps the code when the coupon lookup fails: the delete still answers success", async () => {
    const { coupons, admin, create, remove, statuses, draft } = setup();
    const promotionId = await draft();
    const blind = over(coupons, {
      listByPromotionRefs: async () => ({ status: 500, body: {} }),
    } as Partial<CouponsController>);

    expect((await remove(promotionId, admin({ coupons: blind }))).status).toBe(200);

    expect(await statuses()).toEqual([]);
    expect((await create()).status).toBe(422);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("picks another value when the one it picked for the retired code is taken", async () => {
    const { admin, create, remove, draft, collidingCoupons } = setup();
    const promotionId = await draft();
    const { coupons, tried } = collidingCoupons(2);

    expect((await remove(promotionId, admin({ coupons }))).status).toBe(200);

    expect(new Set(tried).size).toBe(3);
    expect((await create()).status).toBe(201);
  });

  it("gives up after three taken values: the delete still answers success", async () => {
    const { admin, create, remove, statuses, draft, couponsOf, collidingCoupons } = setup();
    const promotionId = await draft();
    const { coupons, tried } = collidingCoupons(Number.POSITIVE_INFINITY);

    expect((await remove(promotionId, admin({ coupons }))).status).toBe(200);

    expect(tried).toHaveLength(3);
    expect(await statuses()).toEqual([]);
    // Left as a delete on the old code left it: the code kept, the coupon off.
    expect(await couponsOf(promotionId)).toEqual([{ code: "SAVE10", status: "disabled" }]);
    expect((await create()).status).toBe(422);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("keeps the code redeemed between the coupon list and the retirement", async () => {
    const { coupons, admin, create, remove, draft, couponsOf, usage, redeem } = setup();
    const promotionId = await draft();
    let listings = 0;
    const racing = over(coupons, {
      listByPromotionRefs: async (
        request: Parameters<CouponsController["listByPromotionRefs"]>[0],
      ) => {
        const listed = await coupons.listByPromotionRefs(request);
        // The delete reads the discount first; the second listing is the one the freeing uses.
        if ((listings += 1) === 2) expect((await redeem()).status).toBe(200);
        return listed;
      },
    } as Partial<CouponsController>);

    expect((await remove(promotionId, admin({ coupons: racing }))).status).toBe(200);

    expect(await couponsOf(promotionId)).toEqual([{ code: "SAVE10", status: "disabled" }]);
    expect(await usage("SAVE10")).toBe(1);
    expect((await create()).status).toBe(422);
  });

  it.each([
    [
      "lost to another write",
      async () => {
        throw new ConcurrencyError("busy");
      },
    ],
    ["was refused for a used coupon", async () => ({ status: 409, body: { code: "CONFLICT" } })],
  ])("never retries a retirement that %s", async (_name, answer) => {
    const { coupons, admin, remove, draft, couponsOf } = setup();
    const promotionId = await draft();
    const retire = vi.fn(answer);
    const busy = over(coupons, { retire } as unknown as Partial<CouponsController>);

    expect((await remove(promotionId, admin({ coupons: busy }))).status).toBe(200);

    expect(retire).toHaveBeenCalledTimes(1);
    expect(await couponsOf(promotionId)).toEqual([{ code: "SAVE10", status: "disabled" }]);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("frees and switches off a code in one write: no later step can be lost", async () => {
    const { coupons, admin, create, remove, draft, couponsOf } = setup();
    const promotionId = await draft();
    const noLaterStep = over(coupons, {
      advance: async () => {
        throw new Error("lost");
      },
    } as Partial<CouponsController>);

    expect((await remove(promotionId, admin({ coupons: noLaterStep }))).status).toBe(200);

    expect(await couponsOf(promotionId)).toEqual([
      { code: expect.stringMatching(/^VOID-/), status: "disabled" },
    ]);
    expect((await create()).status).toBe(201);
  });

  it.each([
    [
      "throws",
      async () => {
        throw new Error("lost");
      },
    ],
    ["is refused", async () => ({ status: 409, body: { code: "CONCURRENCY" } })],
  ])(
    "answers a delete with success when switching the coupon off afterwards %s",
    async (_name, advance) => {
      const { coupons, admin, create, remove, statuses } = setup();
      const discountId = idOf(await create());
      const failing = over(coupons, { advance } as Partial<CouponsController>);

      expect((await remove(discountId, admin({ coupons: failing }))).status).toBe(200);

      expect(await statuses()).toEqual([]);
      expect(logged).toHaveBeenCalledTimes(1);
    },
  );
});
