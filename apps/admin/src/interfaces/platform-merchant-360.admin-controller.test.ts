import type { AccessControl, AuditEvent, AuditTrail, Principal } from "@platform/contracts";
import type { PlatformMerchantRow } from "@platform/tenancy";
import { describe, expect, it, vi } from "vitest";
import {
  assemblePlatformMerchant360,
  type PlatformMerchant360Ports,
} from "../application/platform/merchant-360";
import { ok, unavailable, type StoreFacts } from "../application/platform/merchant-facts";
import { AdminGuard } from "./admin-guard";
import { PlatformMerchant360AdminController } from "./platform-merchant-360.admin-controller";

const PLATFORM = "00000000-0000-4000-8000-000000000001";
const MERCHANT = "00000000-0000-4000-8000-000000000002";
const staff: Principal = { id: "staff-1", kind: "staff", roles: [], tenantId: PLATFORM };

const NOT_FOUND_BODY = {
  code: "NOT_FOUND",
  message: "Merchant not found",
  retryable: false,
  fields: [],
};

const row = (): PlatformMerchantRow => ({
  id: MERCHANT,
  slug: "alpha-store",
  name: "Alpha Store",
  status: "active",
  createdAt: "2026-10-16T00:00:00.000Z",
  ownerEmail: "owner@alpha.test",
});

const storeFacts = (): StoreFacts => ({
  siteType: ok("store"),
  currency: ok("EGP"),
  timezone: ok("Africa/Cairo"),
  staffCount: ok(1),
  lastStaffSignInAt: ok(null),
  ordersPlaced: ok(0),
  lastOrderAt: ok(null),
  productCount: ok(0),
  customerCount: ok(0),
  enabledPaymentMethods: unavailable("not_configured"),
  enabledCarriers: ok([]),
  themePublished: ok(false),
  shippingZoneCount: ok(0),
});

function setup(options: { readonly allowed: boolean; readonly found?: boolean }) {
  const asked: string[] = [];
  const accessControl: AccessControl = {
    authorize: (_principal, permission) => {
      asked.push(permission);
      return Promise.resolve(options.allowed);
    },
  };
  const auditTrail: AuditTrail = { record: (_entry: AuditEvent) => Promise.resolve() };
  const guard = new AdminGuard({ accessControl, auditTrail, clock: { now: () => new Date(0) } });
  const findMerchant = vi.fn(() => Promise.resolve(options.found === false ? null : row()));
  const listDomains = vi.fn(() => Promise.resolve([]));
  const readStoreFacts = vi.fn(() => Promise.resolve(storeFacts()));
  const ports: PlatformMerchant360Ports = {
    findMerchant,
    listDomains,
    readStoreFacts,
    logger: { error: vi.fn() },
  };
  return {
    controller: new PlatformMerchant360AdminController({ guard, ports }),
    ports,
    asked,
    findMerchant,
    listDomains,
    readStoreFacts,
  };
}

describe("PlatformMerchant360AdminController.get", () => {
  it("K1: the platform tenant id as the merchant is a 404 and nothing is read", async () => {
    expect.hasAssertions();
    const { controller, findMerchant, listDomains, readStoreFacts } = setup({ allowed: true });
    const response = await controller.get(staff, {
      merchantId: PLATFORM,
      platformTenantId: PLATFORM,
    });
    expect(response).toEqual({ status: 404, body: NOT_FOUND_BODY });
    expect(findMerchant).not.toHaveBeenCalled();
    expect(listDomains).not.toHaveBeenCalled();
    expect(readStoreFacts).not.toHaveBeenCalled();
  });

  it("K1b: an upper-case spelling of the platform tenant id is a 404 too", async () => {
    expect.hasAssertions();
    const platformLower = "00000000-0000-4000-8000-00000000000a";
    const platformUpper = "00000000-0000-4000-8000-00000000000A";
    expect(platformUpper).not.toBe(platformLower);
    const { controller, findMerchant } = setup({ allowed: true });
    const response = await controller.get(staff, {
      merchantId: platformUpper,
      platformTenantId: platformLower,
    });
    expect(response).toEqual({ status: 404, body: NOT_FOUND_BODY });
    expect(findMerchant).not.toHaveBeenCalled();
  });

  it("K2: an id that is not a UUID is a 404 with the same body and nothing is read", async () => {
    expect.hasAssertions();
    const { controller, findMerchant, readStoreFacts } = setup({ allowed: true });
    const response = await controller.get(staff, {
      merchantId: "not-a-uuid",
      platformTenantId: PLATFORM,
    });
    expect(response).toEqual({ status: 404, body: NOT_FOUND_BODY });
    expect(findMerchant).not.toHaveBeenCalled();
    expect(readStoreFacts).not.toHaveBeenCalled();
  });

  it("K3: a principal without platform:read gets the 403 and no port is called", async () => {
    expect.hasAssertions();
    const { controller, asked, findMerchant, listDomains, readStoreFacts } = setup({
      allowed: false,
    });
    const response = await controller.get(staff, {
      merchantId: MERCHANT,
      platformTenantId: PLATFORM,
    });
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).toContain('Missing permission \\"platform:read\\"');
    expect(asked).toEqual(["platform:read"]);
    expect(findMerchant).not.toHaveBeenCalled();
    expect(listDomains).not.toHaveBeenCalled();
    expect(readStoreFacts).not.toHaveBeenCalled();
  });

  it("K4: an unknown merchant is the same 404", async () => {
    expect.hasAssertions();
    const { controller, findMerchant } = setup({ allowed: true, found: false });
    const response = await controller.get(staff, {
      merchantId: MERCHANT,
      platformTenantId: PLATFORM,
    });
    expect(response).toEqual({ status: 404, body: NOT_FOUND_BODY });
    expect(findMerchant).toHaveBeenCalledTimes(1);
  });

  it("K5: a known merchant answers 200 with exactly the assembler's value", async () => {
    expect.hasAssertions();
    const { controller, ports } = setup({ allowed: true });
    const response = await controller.get(staff, {
      merchantId: MERCHANT,
      platformTenantId: PLATFORM,
    });
    const assembled = await assemblePlatformMerchant360(ports, MERCHANT);
    if (assembled.kind !== "ok") throw new Error("expected an ok assembly");
    expect(response.status).toBe(200);
    expect(response.body).toEqual(assembled.value);
  });
});
