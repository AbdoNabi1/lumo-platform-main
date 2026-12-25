import type { Principal } from "@platform/contracts";
import type { ReturnsController } from "@platform/returns";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";

/**
 * A controller input minus `actorId`: the facade — never the route or the body — is the only place that knows the
 * principal, so it injects `actorId` and the caller cannot name one.
 */
type WithoutActor<T extends { readonly actorId: string }> = Omit<T, "actorId">;

export interface ReturnsAdminControllerDeps {
  readonly returns: ReturnsController;
  readonly guard: AdminGuard;
}

/**
 * Wires the **Returns** admin screen to the Returns context (Sprint 4.11 — Returns' first admin
 * wiring). Pure delegation over the 8 backoffice-relevant actions (create/decision/rma/receive/
 * inspection/accept/transitions/resolution), per `SPRINT_4_11_RETURNS_CORE_REPORT.md` §2's "8
 * versioned zod routes". Every action authorizes the acting principal first (RBAC seam, ADR-0007;
 * permissive until real RBAC lands).
 */
export class ReturnsAdminController {
  private readonly returns: ReturnsController;
  private readonly guard: AdminGuard;

  constructor(deps: ReturnsAdminControllerDeps) {
    this.returns = deps.returns;
    this.guard = deps.guard;
  }

  async create(
    principal: Principal,
    input: Parameters<ReturnsController["create"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:create");
    if (denied) return denied;
    return this.returns.create(input);
  }

  async decision(
    principal: Principal,
    input: Parameters<ReturnsController["decision"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:decision");
    if (denied) return denied;
    return this.returns.decision(input);
  }

  async rma(
    principal: Principal,
    input: Parameters<ReturnsController["rma"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:rma");
    if (denied) return denied;
    return this.returns.rma(input);
  }

  /** LEGACY `/receive`: records an unverified staff receipt (`legacy_staff_receipt`), never manual evidence. */
  async receive(
    principal: Principal,
    input: WithoutActor<Parameters<ReturnsController["receive"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:receive");
    if (denied) return denied;
    return this.returns.receive({ ...input, actorId: principal.id });
  }

  /** The manual receipt attestation (`returns:receive`); the only writer of manual evidence. */
  async markReceived(
    principal: Principal,
    input: WithoutActor<Parameters<ReturnsController["markReceived"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:receive");
    if (denied) return denied;
    return this.returns.markReceived({ ...input, actorId: principal.id });
  }

  async inspection(
    principal: Principal,
    input: WithoutActor<Parameters<ReturnsController["inspection"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:inspection");
    if (denied) return denied;
    return this.returns.inspection({ ...input, actorId: principal.id });
  }

  /** Rejects the inspected items. No new permission string (C-B12): it is an acceptance decision, so `returns:accept`. */
  async rejectItems(
    principal: Principal,
    input: WithoutActor<Parameters<ReturnsController["rejectItems"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:accept");
    if (denied) return denied;
    return this.returns.rejectItems({ ...input, actorId: principal.id });
  }

  /** LEGACY accept: authorizes, then ALWAYS answers 409 `UPDATE_REQUIRED` — no state change, no stock. */
  async accept(
    principal: Principal,
    input: Parameters<ReturnsController["accept"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:accept");
    if (denied) return denied;
    return this.returns.accept(input);
  }

  /**
   * The versioned accept decision (`returns:accept`). The actor is the authenticated principal; replay is durable in the
   * domain (by return and canonical intent), so the transport needs no idempotency key.
   */
  async acceptDecision(
    principal: Principal,
    input: WithoutActor<Parameters<ReturnsController["acceptDecision"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:accept");
    if (denied) return denied;
    return this.returns.acceptDecision({ ...input, actorId: principal.id });
  }

  /** Closing a return without the refund that was decided gives up money the customer is owed: `payments:refund` too. */
  async advance(
    principal: Principal,
    {
      withoutRefund,
      ...input
    }: Omit<Parameters<ReturnsController["advance"]>[0], "withoutRefund"> & {
      readonly withoutRefund?: { readonly note: string };
    },
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:advance");
    if (denied) return denied;
    if (withoutRefund === undefined) return this.returns.advance(input);
    const refundDenied = await this.guard.ensure(principal, "payments:refund");
    if (refundDenied) return refundDenied;
    return this.returns.advance({
      ...input,
      withoutRefund: { note: withoutRefund.note, actorId: principal.id },
    });
  }

  async getByOrder(
    principal: Principal,
    input: Parameters<ReturnsController["getByOrder"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:read");
    if (denied) return denied;
    return this.returns.getByOrder(input);
  }

  /** Every return of one order plus what is still returnable (the complete answer; `getByOrder` is the newest only). */
  async listByOrder(
    principal: Principal,
    input: Omit<Parameters<ReturnsController["listByOrder"]>[0], "actorId">,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:read");
    if (denied) return denied;
    // the authenticated reader is the actor of the accept preview (never a caller-supplied one)
    return this.returns.listByOrder({ ...input, actorId: principal.id });
  }

  /**
   * Replacement and repair move no money and need `returns:resolution` only. A refund also needs the live
   * `payments:refund`, checked before any use case, so a denied caller decides nothing and reaches no Payments call.
   */
  async resolution(
    principal: Principal,
    input: Parameters<ReturnsController["resolution"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "returns:resolution");
    if (denied) return denied;
    if (input.outcome === "refund") {
      const refundDenied = await this.guard.ensure(principal, "payments:refund");
      if (refundDenied) return refundDenied;
    }
    return this.returns.resolution(input);
  }

  /** Sends a decided refund that was never paid. It moves money, so it needs `payments:refund`. */
  async finishRefund(
    principal: Principal,
    input: WithoutActor<Parameters<ReturnsController["finishRefund"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "payments:refund");
    if (denied) return denied;
    return this.returns.finishRefund({ ...input, actorId: principal.id });
  }
}
