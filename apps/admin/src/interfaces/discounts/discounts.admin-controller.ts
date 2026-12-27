import { randomUUID } from "node:crypto";
import type { Clock, Principal } from "@platform/contracts";
import type { Coupon, CouponsController } from "@platform/coupons";
import type { Promotion, PromotionsController } from "@platform/promotions";
import type { Paginated } from "@platform/types";
import { NotFoundError, ValidationError, logger, toErrorEnvelope } from "@platform/utils";
import type { AdminGuard } from "../admin-guard";
import type { AdminResponse } from "../admin-response";
import { discountMethodOf, discountTypeOf, toDiscountDto, toPromotionFields } from "./discount-dto";
import type { DiscountInput } from "./discount-input";

export interface DiscountsAdminControllerDeps {
  readonly promotions: PromotionsController;
  readonly coupons: CouponsController;
  readonly guard: AdminGuard;
  readonly clock: Clock;
}

type DiscountView = "all" | "active" | "scheduled" | "expired";

function fieldError(field: string, message: string): AdminResponse {
  return {
    status: 422,
    body: toErrorEnvelope(new ValidationError("Invalid discount", [{ field, message }])),
  };
}

const codeTaken = () => fieldError("code", "This code is already in use");
const notFound = (): AdminResponse => ({
  status: 404,
  body: toErrorEnvelope(new NotFoundError("Discount not found")),
});
const isOk = (response: AdminResponse) => response.status >= 200 && response.status < 300;

/**
 * The admin Discounts screen's API (Phase 2): one Shopify-style discount over a Promotion (the
 * rule) and, for a code, a Coupon (the code, its limits, its usage). The merchant never sees the
 * split. Reads need `promotions:read`; every write needs `promotions:create` — the two permissions
 * the Ory seed grants.
 */
export class DiscountsAdminController {
  private readonly deps: DiscountsAdminControllerDeps;

  constructor(deps: DiscountsAdminControllerDeps) {
    this.deps = deps;
  }

  async list(
    principal: Principal,
    input: {
      readonly tenantId: string;
      readonly view: DiscountView;
      readonly q?: string;
      readonly first?: number;
      readonly after?: string;
    },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "promotions:read");
    if (denied) return denied;
    const q = input.q?.trim() ?? "";
    let alsoIds: readonly string[] = [];
    if (q !== "") {
      const found = await this.deps.coupons.findPromotionRefsByCode({
        tenantId: input.tenantId,
        fragment: q,
      });
      if (isOk(found))
        alsoIds = (found.body as { readonly promotionRefs: readonly string[] }).promotionRefs;
    }
    const page = await this.deps.promotions.listForAdmin({
      tenantId: input.tenantId,
      view: input.view,
      ...(q === "" ? {} : { search: q, alsoIds }),
      ...(input.first === undefined ? {} : { first: input.first }),
      ...(input.after === undefined ? {} : { after: input.after }),
    });
    if (!isOk(page)) return page;
    const { items, pageInfo } = page.body as Paginated<Promotion>;
    const coupons = await this.couponsOf(
      input.tenantId,
      items.map((p) => p.id.toString()),
    );
    const now = this.deps.clock.now();
    return {
      status: 200,
      body: {
        items: items.map((p) => toDiscountDto(p, coupons.get(p.id.toString()), now)),
        pageInfo,
      },
    };
  }

  async get(
    principal: Principal,
    input: { readonly tenantId: string; readonly discountId: string },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "promotions:read");
    if (denied) return denied;
    return this.read(input.tenantId, input.discountId, 200);
  }

  async create(
    principal: Principal,
    input: { readonly tenantId: string; readonly input: DiscountInput },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "promotions:create");
    if (denied) return denied;
    const { tenantId, input: discount } = input;
    if (discount.method === "code") {
      const holder = await this.deps.coupons.getByCode({ tenantId, code: discount.code ?? "" });
      if (holder.status === 200) return codeTaken();
    }
    const created = await this.deps.promotions.create({
      tenantId,
      method: discount.method,
      ...toPromotionFields(discount),
    });
    if (created.status !== 201) return created;
    const { promotionId } = created.body as { readonly promotionId: string };
    // Promotion, code and activation are three writes in two modules, with no transaction around
    // them: what a failed step leaves is taken back, unless the discount turns out to have
    // started. A stop in between (a crash) leaves a draft that holds its code; deleting that
    // discount frees the code.
    let failure: AdminResponse | undefined;
    try {
      failure = await this.addCodeAndActivate(tenantId, promotionId, discount);
    } catch (error) {
      if (!(await this.withdrawUnlessActive(tenantId, promotionId))) throw error;
    }
    if (failure !== undefined && !(await this.withdrawUnlessActive(tenantId, promotionId))) {
      return failure;
    }
    return this.read(tenantId, promotionId, 201);
  }

  /** The second and third write of a creation; the answer to give when one is refused. */
  private async addCodeAndActivate(
    tenantId: string,
    promotionId: string,
    discount: DiscountInput,
  ): Promise<AdminResponse | undefined> {
    if (discount.method === "code") {
      const coupon = await this.deps.coupons.create({
        tenantId,
        code: discount.code ?? "",
        promotionRef: promotionId,
        multiUse: !discount.oncePerCustomer,
        ...(discount.usageLimit === undefined ? {} : { usageLimit: discount.usageLimit }),
      });
      if (coupon.status !== 201) return coupon.status === 409 ? codeTaken() : coupon;
    }
    const activated = await this.deps.promotions.advance({
      tenantId,
      promotionId,
      toStatus: "active",
    });
    return isOk(activated) ? undefined : activated;
  }

  /**
   * Takes back a creation that failed half way. A promotion archived while still a draft gives its
   * code back. One that cannot be archived that way is left as it is, and the answer is `true` when
   * it is active all the same (the write landed, its reply did not).
   */
  private async withdrawUnlessActive(tenantId: string, promotionId: string): Promise<boolean> {
    try {
      const archived = await this.deps.promotions.advance({
        tenantId,
        promotionId,
        toStatus: "archived",
        expectedStatus: "draft",
      });
      if (isOk(archived)) {
        await this.freeCode(tenantId, promotionId);
        return false;
      }
    } catch (error) {
      logger.error("failed discount not archived", { tenantId, promotionId, error: reason(error) });
    }
    try {
      const response = await this.deps.promotions.get({ tenantId, promotionId });
      return response.status === 200 && (response.body as Promotion).status.value === "active";
    } catch {
      // The failure being reported is the one that matters.
      return false;
    }
  }

  /**
   * Gives back the code of a promotion that was just archived from `draft`: nothing can activate it
   * now and it never ran. The coupon row stays, under a code of its own (one code per shop is a
   * unique key), and is switched off, in one write that refuses a coupon used meanwhile. Only the
   * one coupon of the promotion. What cannot be done is logged and leaves the code taken. Says
   * whether it was done.
   */
  private async freeCode(tenantId: string, promotionId: string): Promise<boolean> {
    try {
      const found = await this.deps.coupons.listByPromotionRefs({
        tenantId,
        promotionRefs: [promotionId],
      });
      if (!isOk(found)) throw new Error(`the coupon lookup answered ${found.status}`);
      const { items } = found.body as { readonly items: readonly Coupon[] };
      const [coupon] = items;
      if (coupon === undefined) return false;
      if (items.length > 1) throw new Error(`${items.length} coupons: left as they are`);
      await this.retireCode(tenantId, promotionId, coupon.id.toString());
      return true;
    } catch (error) {
      logger.error("discount code not freed", { tenantId, promotionId, error: reason(error) });
      return false;
    }
  }

  /**
   * Gives the coupon a code nobody types and switches it off. Only a value already taken is drawn
   * again (3 draws at most): a coupon used or changed meanwhile is left as it is.
   */
  private async retireCode(tenantId: string, promotionId: string, couponId: string): Promise<void> {
    for (let draw = 1; ; draw += 1) {
      const retired = await this.deps.coupons.retire({
        tenantId,
        couponId,
        promotionRef: promotionId,
        code: `VOID-${randomUUID().replaceAll("-", "").slice(0, 27)}`,
      });
      if (isOk(retired)) return;
      const { code } = retired.body as { readonly code?: string };
      if (code !== "COUPON_CODE_TAKEN" || draw === 3) {
        throw new Error(`the retirement answered ${retired.status} ${code}`);
      }
    }
  }

  /** Switches a deleted discount's coupon off. The discount is gone: a failure is only logged. */
  private async disableCoupon(tenantId: string, couponId: string): Promise<void> {
    try {
      const disabled = await this.deps.coupons.advance({
        tenantId,
        couponId,
        toStatus: "disabled",
      });
      if (!isOk(disabled)) throw new Error(`the coupon answered ${disabled.status}`);
    } catch (error) {
      logger.error("deleted discount's coupon not disabled", {
        tenantId,
        couponId,
        error: reason(error),
      });
    }
  }

  async update(
    principal: Principal,
    input: {
      readonly tenantId: string;
      readonly discountId: string;
      readonly input: DiscountInput;
    },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "promotions:create");
    if (denied) return denied;
    const { tenantId, discountId, input: discount } = input;
    const loaded = await this.load(tenantId, discountId);
    if (loaded === null) return notFound();
    const { promotion, coupon } = loaded;
    if (
      discount.type !== discountTypeOf(promotion) ||
      discount.method !== discountMethodOf(promotion, coupon)
    ) {
      return fieldError("type", "A discount's type and method cannot be changed");
    }
    if (discount.method === "code") {
      const holder = await this.deps.coupons.getByCode({ tenantId, code: discount.code ?? "" });
      if (holder.status === 200 && (holder.body as Coupon).promotionRef !== discountId)
        return codeTaken();
    }
    // The form's fields go first, so nothing in them can replace the tenant or the promotion id.
    const updated = await this.deps.promotions.update({
      ...toPromotionFields(discount),
      tenantId,
      promotionId: discountId,
    });
    if (!isOk(updated)) return updated;
    if (coupon !== undefined) {
      const reconfigured = await this.deps.coupons.reconfigure({
        tenantId,
        couponId: coupon.id.toString(),
        code: discount.code ?? coupon.code.value,
        multiUse: !discount.oncePerCustomer,
        ...(discount.usageLimit === undefined ? {} : { usageLimit: discount.usageLimit }),
      });
      if (reconfigured.status === 409) return codeTaken();
      if (!isOk(reconfigured)) return reconfigured;
    }
    return this.read(tenantId, discountId, 200);
  }

  /** Shopify's "Deactivate": the discount stops at once and reads as expired. */
  async deactivate(
    principal: Principal,
    input: { readonly tenantId: string; readonly discountId: string },
  ): Promise<AdminResponse> {
    return this.transition(principal, input, {
      promotionFrom: "active",
      promotionTo: "paused",
      couponFrom: "active",
      couponTo: "disabled",
    });
  }

  async activate(
    principal: Principal,
    input: { readonly tenantId: string; readonly discountId: string },
  ): Promise<AdminResponse> {
    return this.transition(principal, input, {
      promotionFrom: "paused",
      promotionTo: "active",
      couponFrom: "disabled",
      couponTo: "active",
    });
  }

  /** Deleting archives the promotion (it leaves every list) and disables its code. */
  async remove(
    principal: Principal,
    input: { readonly tenantId: string; readonly discountId: string },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "promotions:create");
    if (denied) return denied;
    const loaded = await this.load(input.tenantId, input.discountId);
    if (loaded === null) return notFound();
    // A draft never ran. Archived in a write that holds only while it is still a draft, it never
    // will, and its code can go to the next discount. Any other status may have run: code kept.
    const draft = loaded.promotion.status.value === "draft";
    const archived = await this.deps.promotions.advance({
      tenantId: input.tenantId,
      promotionId: input.discountId,
      toStatus: "archived",
      ...(draft ? { expectedStatus: "draft" as const } : {}),
    });
    if (!isOk(archived)) return archived;
    // The discount is deleted from here on: what fails with its coupon does not change the answer.
    const freed = draft && (await this.freeCode(input.tenantId, input.discountId));
    if (!freed && loaded.coupon !== undefined && loaded.coupon.status.value === "active") {
      await this.disableCoupon(input.tenantId, loaded.coupon.id.toString());
    }
    return { status: 200, body: { id: input.discountId, deleted: true } };
  }

  private async transition(
    principal: Principal,
    input: { readonly tenantId: string; readonly discountId: string },
    steps: {
      readonly promotionFrom: string;
      readonly promotionTo: "paused" | "active";
      readonly couponFrom: string;
      readonly couponTo: "disabled" | "active";
    },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "promotions:create");
    if (denied) return denied;
    const loaded = await this.load(input.tenantId, input.discountId);
    if (loaded === null) return notFound();
    if (loaded.promotion.status.value === steps.promotionFrom) {
      const moved = await this.deps.promotions.advance({
        tenantId: input.tenantId,
        promotionId: input.discountId,
        toStatus: steps.promotionTo,
      });
      if (!isOk(moved)) return moved;
    }
    if (loaded.coupon !== undefined && loaded.coupon.status.value === steps.couponFrom) {
      const moved = await this.deps.coupons.advance({
        tenantId: input.tenantId,
        couponId: loaded.coupon.id.toString(),
        toStatus: steps.couponTo,
      });
      if (!isOk(moved)) return moved;
    }
    return this.read(input.tenantId, input.discountId, 200);
  }

  private async load(
    tenantId: string,
    discountId: string,
  ): Promise<{ readonly promotion: Promotion; readonly coupon: Coupon | undefined } | null> {
    const response = await this.deps.promotions.get({ tenantId, promotionId: discountId });
    if (response.status !== 200) return null;
    const promotion = response.body as Promotion;
    if (promotion.status.value === "archived") return null;
    return { promotion, coupon: (await this.couponsOf(tenantId, [discountId])).get(discountId) };
  }

  private async couponsOf(
    tenantId: string,
    promotionRefs: readonly string[],
  ): Promise<Map<string, Coupon>> {
    if (promotionRefs.length === 0) return new Map();
    const response = await this.deps.coupons.listByPromotionRefs({ tenantId, promotionRefs });
    const items = isOk(response)
      ? (response.body as { readonly items: readonly Coupon[] }).items
      : [];
    return new Map(items.map((c) => [c.promotionRef, c]));
  }

  private async read(tenantId: string, discountId: string, status: number): Promise<AdminResponse> {
    const loaded = await this.load(tenantId, discountId);
    if (loaded === null) return notFound();
    return { status, body: toDiscountDto(loaded.promotion, loaded.coupon, this.deps.clock.now()) };
  }
}

/** What a log line says of a caught failure. */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
