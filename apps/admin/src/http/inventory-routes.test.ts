import { NotFoundError, ValidationError, BusinessRuleError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import type { StockTarget } from "../interfaces/stock-target-validator";
import {
  adjustInventoryBody,
  inventoryAdjustmentsQuery,
  refusalResponse,
  stockLevelsQuery,
  toAdjustInput,
  toAdjustmentDto,
  toVariantStockRowDto,
} from "./inventory-routes";

beforeEach(() => {
  expect.hasAssertions();
});

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const target: StockTarget = {
  productId: id(1),
  variantId: id(0x11),
  warehouseId: id(0x101),
  productHasSingleVariant: true,
};
const ctx = { tenantId: "tenant-a", actorId: "staff-1", target };
const base = { productId: id(1), warehouseId: id(0x101) };

describe("inventory-routes helpers", () => {
  it("toAdjustInput picks the single present key as mode", () => {
    const onHand = toAdjustInput(adjustInventoryBody.parse({ ...base, onHand: 5 }), ctx);
    const available = toAdjustInput(adjustInventoryBody.parse({ ...base, available: 5 }), ctx);
    const delta = toAdjustInput(adjustInventoryBody.parse({ ...base, delta: -2 }), ctx);
    expect([onHand.mode, available.mode, delta.mode]).toEqual(["onHand", "available", "delta"]);
    expect(onHand).toMatchObject({
      onHand: 5,
      variantId: target.variantId,
      productHasSingleVariant: true,
    });
    expect(delta).toMatchObject({ delta: -2, tenantId: "tenant-a" });
  });

  it("actorId is set last and cannot be overridden", () => {
    const body = {
      ...adjustInventoryBody.parse({ ...base, delta: 1 }),
      actorId: "staff-evil",
      tenantId: "other",
    };
    const input = toAdjustInput(body as never, ctx);
    expect(input.actorId).toBe("staff-1");
    expect(input.tenantId).toBe("tenant-a");
  });

  it("refusalResponse maps NotFound 404, BusinessRule 409, Validation 422", () => {
    expect(refusalResponse(new NotFoundError("x")).status).toBe(404);
    expect(refusalResponse(new BusinessRuleError("x")).status).toBe(409);
    expect(refusalResponse(new ValidationError("x", [])).status).toBe(422);
  });

  it("the read query schemas coerce first, keep tracked a literal, and require productId with variantId", () => {
    expect(stockLevelsQuery.parse({ first: "25", tracked: "true" })).toEqual({
      first: 25,
      tracked: "true",
    });
    expect(stockLevelsQuery.safeParse({ tracked: "maybe" }).success).toBe(false);
    expect(stockLevelsQuery.safeParse({ after: "nope" }).success).toBe(false);
    expect(stockLevelsQuery.safeParse({ first: "101" }).success).toBe(false);
    expect(inventoryAdjustmentsQuery.safeParse({ variantId: id(0x11) }).success).toBe(false);
    expect(
      inventoryAdjustmentsQuery.safeParse({ productId: id(1), variantId: id(0x11) }).success,
    ).toBe(true);
    // unknown keys (a smuggled soleVariantId / tenantId) are stripped, never forwarded
    expect(
      inventoryAdjustmentsQuery.parse({ productId: id(1), soleVariantId: id(0x11), tenantId: "x" }),
    ).toEqual({
      productId: id(1),
    });
  });

  it("toVariantStockRowDto takes the first RESOLVABLE image candidate and never leaks the candidate list", () => {
    const row = {
      productId: id(1),
      variantId: id(0x11),
      productTitle: "Mug",
      variantTitle: null,
      sku: "MUG",
      imageAssetCandidates: ["gone", "asset-2", "asset-3"],
      tracksInventory: true,
      inventoryPolicy: "deny",
      productStatus: "published",
      levels: [],
      totals: null,
    } as const;
    const images = new Map([
      ["asset-2", { id: "asset-2", url: "https://cdn.test/2", alt: null, width: 1, height: 1 }],
      ["asset-3", { id: "asset-3", url: "https://cdn.test/3", alt: null, width: 1, height: 1 }],
    ]);
    const dto = toVariantStockRowDto(row, images);
    expect(dto.imageUrl).toBe("https://cdn.test/2");
    expect(Object.keys(dto)).not.toContain("imageAssetCandidates");
    expect(toVariantStockRowDto(row, new Map()).imageUrl).toBeNull();
  });

  it("toAdjustmentDto exposes the label, never the actor id", () => {
    const entry = {
      id: id(0x301),
      tenantId: "tenant-a",
      itemId: id(0x201),
      productRef: id(1),
      variantRef: null,
      warehouseId: id(0x101),
      kind: "adjust",
      reason: "correction",
      delta: 1,
      onHandAfter: 5,
      reservedAfter: 0,
      actorId: "staff-1",
      note: null,
      createdAt: new Date("2026-12-02T10:00:00.000Z"),
    } as const;
    const withLabel = toAdjustmentDto(entry, new Map([["staff-1", "Amira"]]));
    expect(withLabel.actorLabel).toBe("Amira");
    expect(withLabel.createdAt).toBe("2026-12-02T10:00:00.000Z");
    expect(JSON.stringify(withLabel)).not.toContain("staff-1");
    expect(toAdjustmentDto(entry, new Map()).actorLabel).toBeNull();
    expect(
      toAdjustmentDto({ ...entry, actorId: null }, new Map([["staff-1", "Amira"]])).actorLabel,
    ).toBeNull();
  });
});
