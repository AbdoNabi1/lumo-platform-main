import type { AccessControl, Principal } from "@platform/contracts";
import type { InventoryController, WarehouseController } from "@platform/inventory";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuditTrail } from "../infrastructure/in-memory-audit-trail";
import { AdminGuard } from "./admin-guard";
import { InventoryAdminController } from "./inventory.admin-controller";
import type { StockProductVariantsReader } from "./stock-product-variants-reader";

beforeEach(() => {
  expect.hasAssertions();
});

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const TENANT = "tenant-a";
const P1 = id(1);
const V1 = id(0x11);
const V2 = id(0x12);

const principal = (roles: string[]): Principal =>
  ({ id: "staff-1", kind: "staff", tenantId: TENANT, roles }) as Principal;

/** Allows exactly the permissions it is given. */
function accessControl(allowed: readonly string[]): AccessControl {
  return { authorize: (_principal, permission) => Promise.resolve(allowed.includes(permission)) };
}

function build(options: {
  readonly allowed: readonly string[];
  readonly variants?: Awaited<ReturnType<StockProductVariantsReader["find"]>>;
}) {
  const audit = new InMemoryAuditTrail();
  const listStockLevels = vi.fn(() => Promise.resolve({ status: 200, body: { ok: "levels" } }));
  const listAdjustments = vi.fn((_input: unknown) =>
    Promise.resolve({ status: 200, body: { ok: "history" } }),
  );
  const summarizeStock = vi.fn((_input: unknown) =>
    Promise.resolve({
      status: 200,
      body: [{ productId: P1, trackedVariantCount: 1, stockAvailable: 4 }],
    }),
  );
  const find = vi.fn((_tenantId: string, _productId: string) =>
    Promise.resolve(options.variants ?? null),
  );
  const controller = new InventoryAdminController({
    inventory: {
      listStockLevels,
      listAdjustments,
      summarizeStock,
    } as unknown as InventoryController,
    warehouse: {} as WarehouseController,
    guard: new AdminGuard({
      accessControl: accessControl(options.allowed),
      auditTrail: audit,
      clock: { now: () => new Date("2026-12-02T10:00:00.000Z") },
    }),
    stockProductVariants: { find },
  });
  return { controller, audit, listStockLevels, listAdjustments, summarizeStock, find };
}

describe("InventoryAdminController reads (T3-C)", () => {
  it("listStockLevels and listAdjustments require inventory:read (403 otherwise, audited)", async () => {
    const denied = build({ allowed: ["products:read"] });
    const levels = await denied.controller.listStockLevels(principal(["x"]), { tenantId: TENANT });
    expect(levels.status).toBe(403);
    const history = await denied.controller.listAdjustments(principal(["x"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
    });
    expect(history.status).toBe(403);
    expect(denied.listStockLevels).not.toHaveBeenCalled();
    expect(denied.listAdjustments).not.toHaveBeenCalled();
    expect(denied.audit.snapshot().map((e) => [e.permission, e.decision])).toEqual([
      ["inventory:read", "deny"],
      ["inventory:read", "deny"],
    ]);

    const allowed = build({ allowed: ["inventory:read"] });
    expect(
      (await allowed.controller.listStockLevels(principal(["x"]), { tenantId: TENANT })).status,
    ).toBe(200);
    expect(
      (await allowed.controller.listAdjustments(principal(["x"]), { tenantId: TENANT })).status,
    ).toBe(200);
  });

  it("inventory-only authorization: no products permission is needed, and the catalog reader is not called before permission", async () => {
    const inventoryOnly = build({
      allowed: ["inventory:read"],
      variants: [{ id: V1, tracksInventory: true }],
    });
    const response = await inventoryOnly.controller.listAdjustments(principal(["viewer"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
    });
    expect(response.status).toBe(200);

    const refused = build({ allowed: [], variants: [{ id: V1, tracksInventory: true }] });
    await refused.controller.listAdjustments(principal(["none"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
    });
    expect(refused.find).not.toHaveBeenCalled();
  });

  it("one matching sole variant: the reader is called ONCE and the hint is that variant", async () => {
    const h = build({ allowed: ["inventory:read"], variants: [{ id: V1, tracksInventory: true }] });
    await h.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
      first: 20,
    });
    expect(h.find).toHaveBeenCalledTimes(1);
    expect(h.find).toHaveBeenCalledWith(TENANT, P1);
    expect(h.listAdjustments.mock.calls[0]?.[0]).toEqual({
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
      first: 20,
      soleVariantId: V1,
    });
  });

  it("includeOrderShipments passes through untouched; absent stays absent (old callers)", async () => {
    const h = build({ allowed: ["inventory:read"] });
    await h.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      includeOrderShipments: true,
    });
    await h.controller.listAdjustments(principal(["a"]), { tenantId: TENANT });
    expect(h.listAdjustments.mock.calls[0]?.[0]).toEqual({
      tenantId: TENANT,
      includeOrderShipments: true,
      soleVariantId: null,
    });
    expect(h.listAdjustments.mock.calls[1]?.[0]).toEqual({ tenantId: TENANT, soleVariantId: null });
  });

  it("includeOrderReturns passes through untouched and independently of includeOrderShipments; absent stays absent", async () => {
    const h = build({ allowed: ["inventory:read"] });
    await h.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      includeOrderReturns: true,
    });
    await h.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      includeOrderShipments: true,
      includeOrderReturns: false,
    });
    await h.controller.listAdjustments(principal(["a"]), { tenantId: TENANT });
    expect(h.listAdjustments.mock.calls[0]?.[0]).toEqual({
      tenantId: TENANT,
      includeOrderReturns: true,
      soleVariantId: null,
    });
    expect(h.listAdjustments.mock.calls[1]?.[0]).toEqual({
      tenantId: TENANT,
      includeOrderShipments: true,
      includeOrderReturns: false,
      soleVariantId: null,
    });
    expect(h.listAdjustments.mock.calls[2]?.[0]).toEqual({ tenantId: TENANT, soleVariantId: null });
  });

  it("a search/page that would otherwise hide siblings: the hint comes from the FULL set, not the page", async () => {
    // the catalog says the product has TWO variants although a request names only V1
    const h = build({
      allowed: ["inventory:read"],
      variants: [
        { id: V1, tracksInventory: true },
        { id: V2, tracksInventory: true },
      ],
    });
    await h.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
    });
    expect(h.listAdjustments.mock.calls[0]?.[0]).toMatchObject({ soleVariantId: null });
  });

  it("multiple variants, a different sole variant or missing catalog data → null, never broadened", async () => {
    const other = build({
      allowed: ["inventory:read"],
      variants: [{ id: V2, tracksInventory: true }],
    });
    await other.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
    });
    expect(other.listAdjustments.mock.calls[0]?.[0]).toMatchObject({ soleVariantId: null });

    const missing = build({ allowed: ["inventory:read"], variants: null });
    await missing.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
    });
    expect(missing.listAdjustments.mock.calls[0]?.[0]).toMatchObject({ soleVariantId: null });
  });

  it("no reader call without both productId and variantId; a posted soleVariantId can never survive", async () => {
    const h = build({ allowed: ["inventory:read"], variants: [{ id: V1, tracksInventory: true }] });
    await h.controller.listAdjustments(principal(["a"]), { tenantId: TENANT });
    await h.controller.listAdjustments(principal(["a"]), { tenantId: TENANT, productId: P1 });
    expect(h.find).not.toHaveBeenCalled();
    expect(
      h.listAdjustments.mock.calls.map(
        ([input]) => (input as { soleVariantId: unknown }).soleVariantId,
      ),
    ).toEqual([null, null]);

    const smuggled = build({ allowed: ["inventory:read"], variants: null });
    await smuggled.controller.listAdjustments(principal(["a"]), {
      tenantId: TENANT,
      productId: P1,
      variantId: V1,
      ...({ soleVariantId: V1, legacyItemIds: [id(0x201)] } as object),
    });
    expect(smuggled.listAdjustments.mock.calls[0]?.[0]).toMatchObject({ soleVariantId: null });
  });

  it("a failing catalog read propagates instead of broadening history", async () => {
    const h = build({ allowed: ["inventory:read"] });
    h.find.mockRejectedValueOnce(new Error("catalog down"));
    await expect(
      h.controller.listAdjustments(principal(["a"]), {
        tenantId: TENANT,
        productId: P1,
        variantId: V1,
      }),
    ).rejects.toThrow("catalog down");
    expect(h.listAdjustments).not.toHaveBeenCalled();
  });
});

describe("InventoryAdminController.summarizeStock (T4-C)", () => {
  const input = {
    tenantId: TENANT,
    products: [{ productId: P1, variants: [{ id: V1, tracksInventory: true }] }],
  };

  it("with inventory:read → ok with the summaries", async () => {
    const h = build({ allowed: ["inventory:read"] });
    const outcome = await h.controller.summarizeStock(principal(["a"]), input);
    expect(outcome).toEqual({
      kind: "ok",
      summaries: [{ productId: P1, trackedVariantCount: 1, stockAvailable: 4 }],
    });
    expect(h.summarizeStock).toHaveBeenCalledTimes(1);
  });

  it("without inventory:read → redacted, no read and NO audit row (a list must not write a deny per request)", async () => {
    const h = build({ allowed: ["products:read"] });
    expect(await h.controller.summarizeStock(principal(["a"]), input)).toEqual({
      kind: "redacted",
    });
    expect(h.summarizeStock).not.toHaveBeenCalled();
    expect(h.audit.snapshot()).toEqual([]);
  });

  it("a refused read (non-200) is redacted, never zeros", async () => {
    const h = build({ allowed: ["inventory:read"] });
    h.summarizeStock.mockResolvedValueOnce({ status: 422, body: {} } as never);
    expect(await h.controller.summarizeStock(principal(["a"]), input)).toEqual({
      kind: "redacted",
    });
  });
});
