import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import {
  AdvancePromotion,
  CreatePromotion,
  UpdatePromotion,
} from "../application/promotion.use-cases";
import { Promotion } from "../domain/promotion";
import {
  PromotionCondition,
  PromotionReward,
  PromotionRule,
} from "../domain/value-objects/promotion-rule";
import {
  CustomerEligibility,
  PromotionCampaign,
  PromotionSchedule,
} from "../domain/value-objects/promotion-schedule";
import { PromotionsEventTranslator } from "./promotions-event-translator";
import { PrismaPromotionRepository } from "./prisma-promotion-repository";

/**
 * Phase 4 T4.5 — real PostgreSQL coverage for the new `list` read, following the same reference
 * pattern as `services/reviews/src/infrastructure/prisma-review-repository.integration.test.ts`.
 *
 *   DATABASE_URL_TEST=postgresql://lumo:lumo@localhost:5432/lumo_test pnpm --filter @platform/promotions test
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("PrismaPromotionRepository (integration)", () => {
  const clock: Clock = { now: () => new Date("2026-08-30T00:00:00.000Z") };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };

  function wire(tenantId: string) {
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new PromotionsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "promotions",
    });
    const context = rootEventContext(ids);
    const repository = new PrismaPromotionRepository({ prisma, outbox, context });
    const unitOfWork = new PrismaUnitOfWork(prisma);
    return {
      prisma,
      repository,
      save: (promotion: Promotion) =>
        unitOfWork.run((tx) => repository.save(promotion, tenantId, tx)),
    };
  }

  function newPromotion(name: string): Promotion {
    const reward = PromotionReward.create({ type: "percentage", value: 10 });
    if (!reward.ok) throw new Error("test setup: invalid reward");
    const condition = PromotionCondition.create({ scope: "cart", targetRefs: [] });
    const rule = PromotionRule.create("automatic", condition, reward.value, false, 0);
    if (!rule.ok) throw new Error("test setup: invalid rule");
    return Promotion.create(
      UniqueEntityId.from(ids.generate()),
      name,
      rule.value,
      PromotionSchedule.create(new Date("2026-01-01T00:00:00.000Z")),
      CustomerEligibility.everyone(),
      PromotionCampaign.none(),
    );
  }

  it("list filters by tenantId and paginates", async () => {
    const tenantId = `tenant-itest-promotions-${crypto.randomUUID()}`;
    const other = `tenant-itest-promotions-other-${crypto.randomUUID()}`;
    const { prisma, repository, save } = wire(tenantId);
    const { repository: otherRepository, save: saveOther } = wire(other);

    for (let i = 0; i < 3; i += 1) {
      await save(newPromotion(`promo-${i}`));
    }
    await saveOther(newPromotion("promo-x"));

    const page = await repository.list({ first: 2 }, tenantId);
    expect(page.items).toHaveLength(2);
    expect(page.pageInfo.hasNextPage).toBe(true);

    const rest = await repository.list(
      { first: 10, after: page.pageInfo.endCursor ?? undefined },
      tenantId,
    );
    expect(rest.items).toHaveLength(1);
    expect(rest.pageInfo.hasNextPage).toBe(false);

    const otherPage = await otherRepository.list({ first: 10 }, other);
    expect(otherPage.items).toHaveLength(1);
    await prisma.$disconnect();
  });

  function useCases(tenantId: string) {
    const { prisma, repository, save } = wire(tenantId);
    const deps = {
      promotions: repository,
      unitOfWork: new PrismaUnitOfWork(prisma),
      idGenerator: ids,
      clock,
    };
    const version = async (id: string) =>
      (await repository.findById(id, tenantId))?.version ?? null;
    const status = async (id: string) =>
      (await repository.findById(id, tenantId))?.status.value ?? null;
    return { prisma, repository, save, deps, version, status };
  }

  const fields = {
    name: "SAVE10",
    ruleType: "automatic" as const,
    scope: "cart" as const,
    targetRefs: [],
    rewardType: "percentage" as const,
    rewardValue: 10,
    stackable: false,
    priority: 0,
    startsAt: new Date("2026-01-01T00:00:00.000Z"),
  };

  it("create, activate, edit and deactivate each move the version up by one", async () => {
    const tenantId = `tenant-itest-promotions-${crypto.randomUUID()}`;
    const { prisma, deps, version, status } = useCases(tenantId);

    const created = await new CreatePromotion(deps).execute({ ...fields, tenantId });
    if (!created.ok) throw created.error;
    const { promotionId } = created.value;
    expect(await version(promotionId)).toBe(1);

    const advance = new AdvancePromotion(deps);
    expect((await advance.execute({ tenantId, promotionId, toStatus: "active" })).ok).toBe(true);
    expect(await version(promotionId)).toBe(2);

    const edited = await new UpdatePromotion(deps).execute({
      ...fields,
      rewardValue: 15,
      tenantId,
      promotionId,
    });
    expect(edited.ok).toBe(true);
    expect(await version(promotionId)).toBe(3);

    expect((await advance.execute({ tenantId, promotionId, toStatus: "paused" })).ok).toBe(true);
    expect(await version(promotionId)).toBe(4);
    expect(await status(promotionId)).toBe("paused");
    await prisma.$disconnect();
  });

  /** A row as the old create left it: the column default, 0, instead of 1. */
  async function storeStuckDraft(tenantId: string, wired: ReturnType<typeof useCases>) {
    const promotion = newPromotion("STUCK");
    await wired.save(promotion);
    const id = promotion.id.toString();
    await wired.prisma.promotion.updateMany({ where: { id, tenantId }, data: { version: 0 } });
    return id;
  }

  it("a draft stored with version 0 is not applied, and can be archived", async () => {
    const tenantId = `tenant-itest-promotions-${crypto.randomUUID()}`;
    const wired = useCases(tenantId);
    const { prisma, repository, deps, version, status } = wired;
    const promotionId = await storeStuckDraft(tenantId, wired);
    expect(await version(promotionId)).toBe(0);
    expect(await repository.findActive(tenantId)).toHaveLength(0);
    expect(await repository.findActiveAutomatic(tenantId)).toHaveLength(0);

    const result = await new AdvancePromotion(deps).execute({
      tenantId,
      promotionId,
      toStatus: "archived",
    });

    expect(result.ok).toBe(true);
    expect(await status(promotionId)).toBe("archived");
    expect(await version(promotionId)).toBe(1);
    await prisma.$disconnect();
  });

  it("loses a guarded archive to an activation that lands after its read", async () => {
    const tenantId = `tenant-itest-promotions-${crypto.randomUUID()}`;
    const { prisma, repository, deps, status } = useCases(tenantId);
    const created = await new CreatePromotion(deps).execute({ ...fields, tenantId });
    if (!created.ok) throw created.error;
    const { promotionId } = created.value;
    const activatedMeanwhile = Object.create(repository) as typeof repository;
    activatedMeanwhile.findById = async (id, tenant, tx) => {
      const read = await repository.findById(id, tenant, tx);
      await new AdvancePromotion(deps).execute({ tenantId, promotionId, toStatus: "active" });
      return read;
    };

    const archive = new AdvancePromotion({ ...deps, promotions: activatedMeanwhile }).execute({
      tenantId,
      promotionId,
      toStatus: "archived",
      expectedStatus: "draft",
    });

    await expect(archive).rejects.toThrow(ConcurrencyError);
    expect(await status(promotionId)).toBe("active");
    await prisma.$disconnect();
  });

  it("refuses the second of two writes from the same version 0 read", async () => {
    const tenantId = `tenant-itest-promotions-${crypto.randomUUID()}`;
    const wired = useCases(tenantId);
    const { prisma, repository, save, version } = wired;
    const promotionId = await storeStuckDraft(tenantId, wired);
    const first = await repository.findById(promotionId, tenantId);
    const second = await repository.findById(promotionId, tenantId);
    if (first === null || second === null) throw new Error("test setup: not stored");

    await save(first);

    await expect(save(second)).rejects.toThrow(ConcurrencyError);
    expect(await version(promotionId)).toBe(1);
    await prisma.$disconnect();
  });
});
