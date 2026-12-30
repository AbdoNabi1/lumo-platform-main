import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { Guard, isDomainError, UniqueEntityId } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type CursorPage, type Paginated, type Result } from "@platform/types";
import { ConflictError, DomainError, normalizeCode, NotFoundError } from "@platform/utils";
import { Coupon } from "../domain/coupon";
import type { CouponRepository } from "../domain/coupon-repository";
import { CouponCode } from "../domain/value-objects/coupon-code";
import type { CouponStatusValue } from "../domain/value-objects/coupon-status";
import type { PromotionsPort } from "./ports";

export interface CreateCouponInput {
  readonly code: string;
  readonly promotionRef: string;
  readonly multiUse: boolean;
  readonly usageLimit?: number;
  readonly customerRef?: string;
  readonly expiresAt?: Date;
  readonly campaignRef?: string;
  readonly tenantId: string;
}

export interface CouponStatusOutput {
  readonly couponId: string;
  readonly status: string;
}

export interface CouponIdInput {
  readonly couponId: string;
  readonly tenantId: string;
}

export interface AdvanceCouponInput extends CouponIdInput {
  readonly toStatus: CouponStatusValue;
}

export interface CouponDeps {
  readonly coupons: CouponRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
}

/** Creates a coupon in `active` status. */
export class CreateCoupon implements UseCase<CreateCouponInput, CouponStatusOutput, DomainError> {
  private readonly deps: CouponDeps;

  constructor(deps: CouponDeps) {
    this.deps = deps;
  }

  async execute(input: CreateCouponInput): Promise<Result<CouponStatusOutput, DomainError>> {
    const code = CouponCode.create(input.code);
    if (!code.ok) return err(code.error);
    const promotionRef = Guard.againstEmpty(input.promotionRef, "promotionRef");
    if (!promotionRef.ok) return err(promotionRef.error);

    return this.deps.unitOfWork.run<Result<CouponStatusOutput, DomainError>>(async (tx) => {
      const existing = await this.deps.coupons.findByCode(code.value.value, input.tenantId, tx);
      if (existing !== null) {
        return err(new ConflictError(`Coupon code "${code.value.value}" already exists`));
      }
      const id = UniqueEntityId.from(this.deps.idGenerator.generate());
      const coupon = Coupon.create(
        id,
        code.value,
        input.promotionRef,
        input.multiUse,
        input.usageLimit,
        input.customerRef,
        input.expiresAt,
        input.campaignRef,
      );
      await this.deps.coupons.save(coupon, input.tenantId, tx);
      return ok({ couponId: id.toString(), status: coupon.status.value });
    });
  }
}

/** Generic validated transition — used for disable/reactivate/expire. */
export class AdvanceCoupon implements UseCase<AdvanceCouponInput, CouponStatusOutput, DomainError> {
  private readonly deps: CouponDeps;

  constructor(deps: CouponDeps) {
    this.deps = deps;
  }

  async execute(input: AdvanceCouponInput): Promise<Result<CouponStatusOutput, DomainError>> {
    return this.deps.unitOfWork.run<Result<CouponStatusOutput, DomainError>>(async (tx) => {
      const coupon = await this.deps.coupons.findById(input.couponId, input.tenantId, tx);
      if (coupon === null) return err(new NotFoundError("Coupon not found"));

      try {
        coupon.transition(input.toStatus, this.deps.idGenerator.generate(), this.deps.clock.now());
      } catch (error) {
        if (isDomainError(error)) return err(error);
        throw error;
      }

      await this.deps.coupons.save(coupon, input.tenantId, tx);
      return ok({ couponId: coupon.id.toString(), status: coupon.status.value });
    });
  }
}

export interface RedeemCouponInput {
  readonly code: string;
  readonly customerRef: string;
  readonly idempotencyKey: string;
  readonly orderRef?: string;
  readonly email?: string;
  readonly tenantId: string;
}

export interface RedeemCouponOutput extends CouponStatusOutput {
  readonly promotionRef: string;
  readonly duplicate: boolean;
}

export interface RedeemCouponDeps extends CouponDeps {
  readonly promotions: PromotionsPort;
}

/** Redeems a coupon by code, idempotent by `idempotencyKey`, verifying the promotion is active via `PromotionsPort`. */
export class RedeemCoupon implements UseCase<RedeemCouponInput, RedeemCouponOutput, DomainError> {
  private readonly deps: RedeemCouponDeps;

  constructor(deps: RedeemCouponDeps) {
    this.deps = deps;
  }

  async execute(input: RedeemCouponInput): Promise<Result<RedeemCouponOutput, DomainError>> {
    const idempotencyKey = Guard.againstEmpty(input.idempotencyKey, "idempotencyKey");
    if (!idempotencyKey.ok) return err(idempotencyKey.error);

    return this.deps.unitOfWork.run<Result<RedeemCouponOutput, DomainError>>(async (tx) => {
      const coupon = await this.deps.coupons.findByCode(
        normalizeCode(input.code),
        input.tenantId,
        tx,
      );
      if (coupon === null) return err(new NotFoundError("Coupon not found"));

      const alreadyRedeemed = await this.deps.coupons.hasRedemption(
        coupon.id.toString(),
        input.idempotencyKey,
        input.tenantId,
        tx,
      );
      if (alreadyRedeemed) {
        return ok({
          couponId: coupon.id.toString(),
          status: coupon.status.value,
          promotionRef: coupon.promotionRef,
          duplicate: true,
        });
      }

      const promotionActive = await this.deps.promotions.isActive(coupon.promotionRef);
      if (!promotionActive) {
        return err(new ConflictError("The promotion this coupon authorizes is not active"));
      }

      try {
        coupon.redeem(
          input.idempotencyKey,
          input.customerRef,
          this.deps.clock.now(),
          this.deps.idGenerator.generate(),
          input.orderRef,
          input.email,
        );
      } catch (error) {
        if (isDomainError(error)) return err(error);
        throw error;
      }

      await this.deps.coupons.save(coupon, input.tenantId, tx);
      return ok({
        couponId: coupon.id.toString(),
        status: coupon.status.value,
        promotionRef: coupon.promotionRef,
        duplicate: false,
      });
    });
  }
}

/** A coupon by the code a customer typed (normalised the same way `CouponCode` stores it). */
export class GetCouponByCode implements UseCase<
  { readonly tenantId: string; readonly code: string },
  Coupon,
  DomainError
> {
  private readonly deps: Pick<CouponDeps, "coupons">;

  constructor(deps: Pick<CouponDeps, "coupons">) {
    this.deps = deps;
  }

  async execute(input: {
    readonly tenantId: string;
    readonly code: string;
  }): Promise<Result<Coupon, DomainError>> {
    const coupon = await this.deps.coupons.findByCode(normalizeCode(input.code), input.tenantId);
    return coupon === null ? err(new NotFoundError("Coupon not found")) : ok(coupon);
  }
}

/** The coupons authorising a set of promotions (admin Discounts list). */
export class ListCouponsByPromotionRefs implements UseCase<
  { readonly tenantId: string; readonly promotionRefs: readonly string[] },
  { readonly items: readonly Coupon[] },
  DomainError
> {
  private readonly deps: Pick<CouponDeps, "coupons">;

  constructor(deps: Pick<CouponDeps, "coupons">) {
    this.deps = deps;
  }

  async execute(input: { readonly tenantId: string; readonly promotionRefs: readonly string[] }) {
    return ok({
      items: await this.deps.coupons.findByPromotionRefs(input.promotionRefs, input.tenantId),
    });
  }
}

/** The promotions whose code contains a search fragment (admin Discounts search). */
export class FindPromotionRefsByCode implements UseCase<
  { readonly tenantId: string; readonly fragment: string },
  { readonly promotionRefs: readonly string[] },
  DomainError
> {
  private readonly deps: Pick<CouponDeps, "coupons">;

  constructor(deps: Pick<CouponDeps, "coupons">) {
    this.deps = deps;
  }

  async execute(input: { readonly tenantId: string; readonly fragment: string }) {
    // Marks alone normalize to nothing, and nothing is part of every code.
    if (normalizeCode(input.fragment) === "") return ok({ promotionRefs: [] as readonly string[] });
    return ok({
      promotionRefs: await this.deps.coupons.findPromotionRefsByCode(
        input.fragment,
        input.tenantId,
      ),
    });
  }
}

export interface ReconfigureCouponInput extends CouponIdInput {
  readonly code: string;
  readonly multiUse: boolean;
  readonly usageLimit?: number;
}

/** Edits a discount code's code and limits; a code used by another coupon is a conflict. */
export class ReconfigureCoupon implements UseCase<
  ReconfigureCouponInput,
  CouponStatusOutput,
  DomainError
> {
  private readonly deps: CouponDeps;

  constructor(deps: CouponDeps) {
    this.deps = deps;
  }

  async execute(input: ReconfigureCouponInput): Promise<Result<CouponStatusOutput, DomainError>> {
    const code = CouponCode.create(input.code);
    if (!code.ok) return err(code.error);
    return this.deps.unitOfWork.run<Result<CouponStatusOutput, DomainError>>(async (tx) => {
      const coupon = await this.deps.coupons.findById(input.couponId, input.tenantId, tx);
      if (coupon === null) return err(new NotFoundError("Coupon not found"));
      const holder = await this.deps.coupons.findByCode(code.value.value, input.tenantId, tx);
      if (holder !== null && holder.id.toString() !== coupon.id.toString()) {
        return err(new ConflictError(`Coupon code "${code.value.value}" already exists`));
      }
      coupon.reconfigure({
        code: code.value,
        multiUse: input.multiUse,
        usageLimit: input.usageLimit,
      });
      await this.deps.coupons.save(coupon, input.tenantId, tx);
      return ok({ couponId: coupon.id.toString(), status: coupon.status.value });
    });
  }
}

/** The value asked for is another coupon's code: draw another. */
export class CouponCodeTakenError extends DomainError {
  readonly retryable = false;

  constructor(code: string) {
    super(`Coupon code "${code}" already exists`, { code: "COUPON_CODE_TAKEN" });
  }
}

export interface RetireCouponCodeInput extends CouponIdInput {
  /** The promotion the caller believes the coupon authorizes. */
  readonly promotionRef: string;
  /** The value that takes the place of the code. */
  readonly code: string;
}

/**
 * Takes an unused coupon's code away, so that it can be given to another: the coupon is renamed
 * and disabled in one write. For callers inside the platform; no route runs it. Everything it
 * checks holds until that write, or the save's version guard refuses it.
 */
export class RetireCouponCode implements UseCase<
  RetireCouponCodeInput,
  CouponStatusOutput,
  DomainError
> {
  private readonly deps: CouponDeps;

  constructor(deps: CouponDeps) {
    this.deps = deps;
  }

  async execute(input: RetireCouponCodeInput): Promise<Result<CouponStatusOutput, DomainError>> {
    const code = CouponCode.create(input.code);
    if (!code.ok) return err(code.error);
    return this.deps.unitOfWork.run<Result<CouponStatusOutput, DomainError>>(async (tx) => {
      const coupon = await this.deps.coupons.findById(input.couponId, input.tenantId, tx);
      if (coupon === null) return err(new NotFoundError("Coupon not found"));
      const status = coupon.status.value;
      if (
        coupon.promotionRef !== input.promotionRef ||
        coupon.usageCount > 0 ||
        coupon.redemptions.length > 0 ||
        (status !== "active" && status !== "disabled")
      ) {
        return err(new ConflictError("This coupon's code cannot be taken away"));
      }
      const holder = await this.deps.coupons.findByCode(code.value.value, input.tenantId, tx);
      if (holder !== null && holder.id.toString() !== coupon.id.toString()) {
        return err(new CouponCodeTakenError(code.value.value));
      }
      coupon.reconfigure({
        code: code.value,
        multiUse: coupon.multiUse,
        usageLimit: coupon.usageLimit,
      });
      if (status === "active") {
        coupon.disable(this.deps.idGenerator.generate(), this.deps.clock.now());
      }
      await this.deps.coupons.save(coupon, input.tenantId, tx);
      return ok({ couponId: coupon.id.toString(), status: coupon.status.value });
    });
  }
}

export interface ListCouponsInput extends CursorPage {
  readonly tenantId: string;
}

export interface ListCouponsDeps {
  readonly coupons: CouponRepository;
}

/** Cursor-paginated coupon listing, most recently created first (Phase A.30 admin Discounts screen). */
export class ListCoupons implements UseCase<ListCouponsInput, Paginated<Coupon>, DomainError> {
  private readonly deps: ListCouponsDeps;

  constructor(deps: ListCouponsDeps) {
    this.deps = deps;
  }

  async execute(input: ListCouponsInput): Promise<Result<Paginated<Coupon>, DomainError>> {
    return ok(await this.deps.coupons.list(input, input.tenantId));
  }
}
