import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { CreateCoupon, RedeemCoupon, RetireCouponCode } from "../application/coupon.use-cases";
import { CouponsEventTranslator } from "./coupons-event-translator";
import { PrismaCouponRepository } from "./prisma-coupon-repository";

/**
 * The guarded retirement of a code against real PostgreSQL.
 *
 *   DATABASE_URL_TEST=postgresql://lumo:***@localhost:5432/lumo_test pnpm --filter @platform/coupons test
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("PrismaCouponRepository (integration)", () => {
  const clock: Clock = { now: () => new Date("2026-08-30T00:00:00.000Z") };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };

  it("finds an Arabic code by a marked part of it, and nothing by marks alone", async () => {
    const tenantId = `tenant-itest-coupons-${crypto.randomUUID()}`;
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new CouponsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "coupons",
    });
    const coupons = new PrismaCouponRepository({ prisma, outbox, context: rootEventContext(ids) });
    const promotionRef = ids.generate();
    const created = await new CreateCoupon({
      coupons,
      unitOfWork: new PrismaUnitOfWork(prisma),
      idGenerator: ids,
      clock,
    }).execute({ tenantId, code: "شيبنج", promotionRef, multiUse: true });
    if (!created.ok) throw created.error;

    expect(await coupons.findPromotionRefsByCode("شِيب", tenantId)).toEqual([promotionRef]);
    for (const nothing of ["", "ـ", "\u064b\u0651"]) {
      expect(await coupons.findPromotionRefsByCode(nothing, tenantId)).toEqual([]);
    }
    await prisma.coupon.deleteMany({ where: { tenantId } });
    await prisma.outboxEntry.deleteMany({ where: { tenantId } });
    await prisma.$disconnect();
  });

  it("refuses the retirement of a code redeemed between its load and its save", async () => {
    const tenantId = `tenant-itest-coupons-${crypto.randomUUID()}`;
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new CouponsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "coupons",
    });
    const coupons = new PrismaCouponRepository({ prisma, outbox, context: rootEventContext(ids) });
    const deps = {
      coupons,
      unitOfWork: new PrismaUnitOfWork(prisma),
      idGenerator: ids,
      clock,
    };
    const promotionRef = ids.generate();
    const created = await new CreateCoupon(deps).execute({
      tenantId,
      code: "SAVE10",
      promotionRef,
      multiUse: true,
    });
    if (!created.ok) throw created.error;
    const { couponId } = created.value;
    const redeem = new RedeemCoupon({ ...deps, promotions: { isActive: async () => true } });
    const redeemedMeanwhile = Object.create(coupons) as PrismaCouponRepository;
    redeemedMeanwhile.findById = async (id, tenant, tx) => {
      const read = await coupons.findById(id, tenant, tx);
      const redeemed = await redeem.execute({
        tenantId,
        code: "SAVE10",
        customerRef: "customer-1",
        idempotencyKey: "order-1",
      });
      if (!redeemed.ok) throw redeemed.error;
      return read;
    };

    const retirement = new RetireCouponCode({ ...deps, coupons: redeemedMeanwhile }).execute({
      tenantId,
      couponId,
      promotionRef,
      code: "VOID-1",
    });

    await expect(retirement).rejects.toThrow(ConcurrencyError);
    const stored = await coupons.findById(couponId, tenantId);
    expect([stored?.code.value, stored?.status.value, stored?.usageCount]).toEqual([
      "SAVE10",
      "active",
      1,
    ]);
    await prisma.$disconnect();
  });
});
