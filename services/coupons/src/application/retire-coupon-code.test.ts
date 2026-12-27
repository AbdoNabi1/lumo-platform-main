import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { Coupon } from "../domain/coupon";
import { CouponRedemption } from "../domain/coupon-redemption";
import { CouponCode } from "../domain/value-objects/coupon-code";
import { CouponStatus, type CouponStatusValue } from "../domain/value-objects/coupon-status";
import { CouponsEventTranslator } from "../infrastructure/coupons-event-translator";
import { InMemoryCouponRepository } from "../infrastructure/in-memory-coupon-repository";
import { InMemoryUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { RetireCouponCode } from "./coupon.use-cases";

const TENANT = "tenant-1";
const clock: Clock = { now: () => new Date("2026-10-16T12:00:00.000Z") };

function build() {
  let n = 0;
  const idGenerator: IdGenerator = { generate: () => `id-${(n += 1)}` };
  const outbox = new OutboxWriter({
    store: new InMemoryOutboxStore(),
    translator: new CouponsEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock,
    producer: "coupons",
  });
  const coupons = new InMemoryCouponRepository({ outbox, context: rootEventContext(idGenerator) });
  const retire = new RetireCouponCode({
    coupons,
    unitOfWork: new InMemoryUnitOfWork(),
    idGenerator,
    clock,
  });
  const store = async (
    id: string,
    code: string,
    state: { status?: CouponStatusValue; usageCount?: number; redeemed?: boolean } = {},
  ) => {
    const value = CouponCode.create(code);
    if (!value.ok) throw value.error;
    const redemptions = state.redeemed
      ? [CouponRedemption.create(UniqueEntityId.from(`${id}-r`), "k", "c-1", clock.now())]
      : [];
    await coupons.save(
      Coupon.reconstitute(
        UniqueEntityId.from(id),
        value.value,
        "p-1",
        true,
        undefined,
        undefined,
        5,
        state.usageCount ?? 0,
        undefined,
        CouponStatus.from(state.status ?? "active"),
        1,
        redemptions,
      ),
      TENANT,
    );
  };
  const stored = async (id: string) => {
    const coupon = await coupons.findById(id, TENANT);
    return [coupon?.code.value, coupon?.status.value];
  };
  const run = (couponId: string, promotionRef = "p-1", code = "VOID-1") =>
    retire.execute({ tenantId: TENANT, couponId, promotionRef, code });
  return { store, stored, run };
}

const errorCode = (result: { ok: boolean; error?: { code: string } }) =>
  result.ok ? null : result.error!.code;

describe("RetireCouponCode", () => {
  it.each(["active", "disabled"] as const)(
    "renames an unused %s coupon and leaves it disabled",
    async (status) => {
      const { store, stored, run } = build();
      await store("c-1", "SAVE10", { status });

      expect((await run("c-1")).ok).toBe(true);

      expect(await stored("c-1")).toEqual(["VOID-1", "disabled"]);
    },
  );

  it.each([
    ["of another promotion", {}, "p-2"],
    ["that was used", { usageCount: 1 }, "p-1"],
    ["with a redemption on record", { redeemed: true }, "p-1"],
    ["that expired", { status: "expired" as const }, "p-1"],
    ["that is depleted", { status: "depleted" as const }, "p-1"],
  ])("refuses a coupon %s and writes nothing", async (_name, state, promotionRef) => {
    const { store, stored, run } = build();
    await store("c-1", "SAVE10", state);
    const before = await stored("c-1");

    expect(errorCode(await run("c-1", promotionRef))).toBe("CONFLICT");

    expect(await stored("c-1")).toEqual(before);
  });

  it("says when the new code is another coupon's", async () => {
    const { store, stored, run } = build();
    await store("c-1", "SAVE10");
    await store("c-2", "VOID-1");

    expect(errorCode(await run("c-1"))).toBe("COUPON_CODE_TAKEN");

    expect(await stored("c-1")).toEqual(["SAVE10", "active"]);
  });

  it("answers not found for a coupon that is not there", async () => {
    expect(errorCode(await build().run("nothing"))).toBe("NOT_FOUND");
  });
});
