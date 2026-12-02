import type { ProductController } from "@platform/catalog";
import type { WarehouseRepository } from "@platform/inventory";
import { BusinessRuleError, NotFoundError, ValidationError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { CatalogStockTargetValidator } from "./stock-target-validator.adapter";

beforeEach(() => {
  expect.hasAssertions();
});

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const TENANT = "tenant-a";
const OTHER = "tenant-b";
const P_SINGLE = id(1);
const V_SINGLE = id(0x11);
const P_MULTI = id(2);
const V_MULTI_A = id(0x21);
const V_MULTI_B = id(0x22);
const P_UNTRACKED = id(5);
const V_UNTRACKED = id(0x51);
const P_DELETED = id(6);
const W_ACTIVE = id(0x101);
const W_INACTIVE = id(0x103);

interface FakeVariant {
  id: string;
  tracks: boolean;
}
interface FakeProduct {
  tenantId: string;
  deleted: boolean;
  variants: FakeVariant[];
}

const PRODUCTS: Record<string, FakeProduct> = {
  [P_SINGLE]: { tenantId: TENANT, deleted: false, variants: [{ id: V_SINGLE, tracks: true }] },
  [P_MULTI]: {
    tenantId: TENANT,
    deleted: false,
    variants: [
      { id: V_MULTI_A, tracks: true },
      { id: V_MULTI_B, tracks: true },
    ],
  },
  [P_UNTRACKED]: {
    tenantId: TENANT,
    deleted: false,
    variants: [{ id: V_UNTRACKED, tracks: false }],
  },
  [P_DELETED]: { tenantId: TENANT, deleted: true, variants: [{ id: id(0x61), tracks: true }] },
};

function build() {
  const calls: string[] = [];
  const products = {
    get: async (input: { tenantId: string; productId: string }) => {
      calls.push(`product:${input.productId}`);
      const found = PRODUCTS[input.productId];
      if (found === undefined || found.tenantId !== input.tenantId) {
        return { status: 404, body: { code: "NOT_FOUND" } };
      }
      return {
        status: 200,
        body: {
          deleted: found.deleted,
          variants: found.variants.map((variant) => ({
            id: { toString: () => variant.id },
            attributes: { tracksInventory: variant.tracks },
          })),
        },
      };
    },
  } as unknown as Pick<ProductController, "get">;
  const warehouses = {
    findById: async (warehouseId: string, tenantId: string) => {
      calls.push(`warehouse:${warehouseId}`);
      if (tenantId !== TENANT) return null;
      if (warehouseId === W_ACTIVE) return { active: true };
      if (warehouseId === W_INACTIVE) return { active: false };
      return null;
    },
  } as unknown as Pick<WarehouseRepository, "findById">;
  return { validator: new CatalogStockTargetValidator(products, warehouses), calls };
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

describe("CatalogStockTargetValidator", () => {
  it("unknown product → NotFound", async () => {
    const { validator } = build();
    const error = await refusal(
      validator.assertWritable(TENANT, { productId: id(0x99), warehouseId: W_ACTIVE }),
    );
    expect(error).toBeInstanceOf(NotFoundError);
  });

  it("deleted product → NotFound", async () => {
    const { validator } = build();
    const error = await refusal(
      validator.assertWritable(TENANT, { productId: P_DELETED, warehouseId: W_ACTIVE }),
    );
    expect(error).toBeInstanceOf(NotFoundError);
  });

  it("another tenant's product → NotFound", async () => {
    const { validator } = build();
    const error = await refusal(
      validator.assertWritable(OTHER, { productId: P_SINGLE, warehouseId: W_ACTIVE }),
    );
    expect(error).toBeInstanceOf(NotFoundError);
  });

  it("variant of another product → NotFound", async () => {
    const { validator } = build();
    const error = await refusal(
      validator.assertWritable(TENANT, {
        productId: P_SINGLE,
        variantId: V_MULTI_A,
        warehouseId: W_ACTIVE,
      }),
    );
    expect(error).toBeInstanceOf(NotFoundError);
  });

  it("unknown / foreign / INACTIVE warehouse → NotFound", async () => {
    const { validator } = build();
    for (const warehouseId of [id(0x999), W_INACTIVE]) {
      const error = await refusal(
        validator.assertWritable(TENANT, { productId: P_SINGLE, warehouseId }),
      );
      expect(error).toBeInstanceOf(NotFoundError);
    }
    const foreign = await refusal(
      validator.assertWritable(OTHER, { productId: P_SINGLE, warehouseId: W_ACTIVE }),
    );
    expect(foreign).toBeInstanceOf(NotFoundError);
  });

  it("untracked variant → BusinessRule 409", async () => {
    const { validator } = build();
    const error = await refusal(
      validator.assertWritable(TENANT, {
        productId: P_UNTRACKED,
        variantId: V_UNTRACKED,
        warehouseId: W_ACTIVE,
      }),
    );
    expect(error).toBeInstanceOf(BusinessRuleError);
    expect((error as BusinessRuleError).code).toBe("BUSINESS_RULE");
  });

  it("all-untracked product without variantId → 409", async () => {
    const { validator } = build();
    const error = await refusal(
      validator.assertWritable(TENANT, { productId: P_UNTRACKED, warehouseId: W_ACTIVE }),
    );
    expect(error).toBeInstanceOf(BusinessRuleError);
  });

  it("multi-variant product without variantId → Validation 422", async () => {
    const { validator } = build();
    const error = await refusal(
      validator.assertWritable(TENANT, { productId: P_MULTI, warehouseId: W_ACTIVE }),
    );
    expect(error).toBeInstanceOf(ValidationError);
    expect(JSON.stringify(error)).toContain("variantId");
  });

  it("single-variant product without variantId resolves to its variant with productHasSingleVariant true", async () => {
    const { validator } = build();
    const target = await validator.assertWritable(TENANT, {
      productId: P_SINGLE,
      warehouseId: W_ACTIVE,
    });
    expect(target).toEqual({
      productId: P_SINGLE,
      variantId: V_SINGLE,
      productHasSingleVariant: true,
      warehouseId: W_ACTIVE,
    });
  });

  it("a named variant of a multi-variant product resolves with productHasSingleVariant false", async () => {
    const { validator } = build();
    const target = await validator.assertWritable(TENANT, {
      productId: P_MULTI,
      variantId: V_MULTI_B,
      warehouseId: W_ACTIVE,
    });
    expect(target).toEqual({
      productId: P_MULTI,
      variantId: V_MULTI_B,
      productHasSingleVariant: false,
      warehouseId: W_ACTIVE,
    });
  });

  it("a non-UUID id rejected by the database (Prisma P2023) is a NotFound, not a 500", async () => {
    const products = {
      get: async () => {
        throw Object.assign(new Error("Inconsistent column data"), { code: "P2023" });
      },
    } as unknown as Pick<ProductController, "get">;
    const warehouses = { findById: async () => null } as unknown as Pick<
      WarehouseRepository,
      "findById"
    >;
    const error = await refusal(
      new CatalogStockTargetValidator(products, warehouses).assertWritable(TENANT, {
        productId: "not-a-uuid",
        warehouseId: W_ACTIVE,
      }),
    );
    expect(error).toBeInstanceOf(NotFoundError);
    const unexpected = {
      get: async () => {
        throw new Error("database down");
      },
    } as unknown as Pick<ProductController, "get">;
    await expect(
      new CatalogStockTargetValidator(unexpected, warehouses).assertWritable(TENANT, {
        productId: P_SINGLE,
        warehouseId: W_ACTIVE,
      }),
    ).rejects.toThrow("database down");
  });

  it("never writes anything (it only calls the two read entry points)", async () => {
    const { validator, calls } = build();
    await validator.assertWritable(TENANT, { productId: P_SINGLE, warehouseId: W_ACTIVE });
    expect(calls).toEqual([`product:${P_SINGLE}`, `warehouse:${W_ACTIVE}`]);
  });
});
