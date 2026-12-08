import type { Principal } from "@platform/contracts";
import { NotFoundError, toErrorEnvelope } from "@platform/utils";
import {
  assemblePlatformMerchant360,
  type PlatformMerchant360Ports,
} from "../application/platform/merchant-360";
import { isMerchantId } from "../application/platform/merchant-facts";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";

export interface PlatformMerchant360AdminControllerDeps {
  readonly guard: AdminGuard;
  readonly ports: PlatformMerchant360Ports;
}

export interface GetMerchant360Input {
  readonly merchantId: string;
  /** The platform's own id: the route passes the request context's tenant, which the strict pin has just proven equals it. */
  readonly platformTenantId: string;
}

const notFound = (): AdminResponse => ({
  status: 404,
  body: toErrorEnvelope(new NotFoundError("Merchant not found")),
});

/**
 * PA-1: the platform staff's read-only Merchant 360. Holds function ports only, so the multi-tenant
 * boot guard finds no construction-time tenant anywhere under it (ADR-0014 8f).
 */
export class PlatformMerchant360AdminController {
  private readonly guard: AdminGuard;
  private readonly ports: PlatformMerchant360Ports;

  constructor(deps: PlatformMerchant360AdminControllerDeps) {
    this.guard = deps.guard;
    this.ports = deps.ports;
  }

  /**
   * 403 without `platform:read`; 404 (one body for all three causes, so the answer is no oracle) for
   * the platform tenant id, a non-UUID id or an unknown merchant; 200 `PlatformMerchant360`.
   */
  async get(principal: Principal, input: GetMerchant360Input): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "platform:read");
    if (denied) return denied;
    // Compared in the canonical lower-case form, so an upper-case spelling of the platform id is
    // refused here too and never reaches the lower-casing profile read.
    const isPlatform = input.merchantId.toLowerCase() === input.platformTenantId.toLowerCase();
    if (isPlatform || !isMerchantId(input.merchantId)) return notFound();
    const result = await assemblePlatformMerchant360(this.ports, input.merchantId);
    if (result.kind === "not_found") return notFound();
    return { status: 200, body: result.value };
  }
}
