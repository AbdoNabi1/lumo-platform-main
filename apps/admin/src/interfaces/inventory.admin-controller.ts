import type { Principal } from "@platform/contracts";
import type {
  InventoryController,
  ProductStockSummary,
  WarehouseController,
} from "@platform/inventory";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";
import type { StockProductVariantsReader } from "./stock-product-variants-reader";

/** The Products list's stock column: either redacted (no `inventory:read`) or the per-product summaries. */
export type StockSummaryOutcome =
  | { readonly kind: "redacted" }
  | { readonly kind: "ok"; readonly summaries: readonly ProductStockSummary[] };

export interface InventoryAdminControllerDeps {
  readonly inventory: InventoryController;
  readonly warehouse: WarehouseController;
  readonly guard: AdminGuard;
  /** The product's full current variant set, read only by `listAdjustments` (R6). */
  readonly stockProductVariants: StockProductVariantsReader;
}

/**
 * Wires the frozen **Inventory** admin screen to the Inventory context. Pure delegation — the
 * screen's `adjust` action maps to `AdjustInventory`, plus receive/reserve/release/commit/transfer
 * and the warehouse registry (register/deactivate, Sprint 4.3). Every action authorizes the
 * acting principal first (RBAC seam, ADR-0007; permissive until real RBAC lands).
 */
export class InventoryAdminController {
  private readonly inventory: InventoryController;
  private readonly warehouse: WarehouseController;
  private readonly guard: AdminGuard;
  private readonly stockProductVariants: StockProductVariantsReader;

  constructor(deps: InventoryAdminControllerDeps) {
    this.stockProductVariants = deps.stockProductVariants;
    this.inventory = deps.inventory;
    this.warehouse = deps.warehouse;
    this.guard = deps.guard;
  }

  async receiveStock(
    principal: Principal,
    input: Parameters<InventoryController["receive"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:receive");
    if (denied) return denied;
    return this.inventory.receive(input);
  }

  async adjustStock(
    principal: Principal,
    input: Parameters<InventoryController["adjust"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:adjust");
    if (denied) return denied;
    return this.inventory.adjust(input);
  }

  async reserveStock(
    principal: Principal,
    input: Parameters<InventoryController["reserve"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:reserve");
    if (denied) return denied;
    return this.inventory.reserve(input);
  }

  async releaseReservation(
    principal: Principal,
    input: Parameters<InventoryController["release"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:release");
    if (denied) return denied;
    return this.inventory.release(input);
  }

  async commitReservation(
    principal: Principal,
    input: Parameters<InventoryController["commit"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:commit");
    if (denied) return denied;
    return this.inventory.commit(input);
  }

  async transferStock(
    principal: Principal,
    input: Parameters<InventoryController["transfer"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:transfer");
    if (denied) return denied;
    return this.inventory.transfer(input);
  }

  async inventoryForProduct(
    principal: Principal,
    input: Parameters<InventoryController["listByProduct"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:read");
    if (denied) return denied;
    return this.inventory.listByProduct(input);
  }

  /**
   * Wave 3a-2 T4-C: the Products list's stock summary. `allows` (not audited), so a products-only principal is
   * redacted — never shown 0 — without a deny audit row on every list. A refusal of the read itself is redacted too.
   */
  async summarizeStock(
    principal: Principal,
    input: Parameters<InventoryController["summarizeStock"]>[0],
  ): Promise<StockSummaryOutcome> {
    if (!(await this.guard.allows(principal, "inventory:read"))) return { kind: "redacted" };
    const response = await this.inventory.summarizeStock(input);
    if (response.status !== 200) return { kind: "redacted" };
    return { kind: "ok", summaries: response.body as readonly ProductStockSummary[] };
  }

  /** Wave 3a-2 T3-C: the Inventory page read model. `inventory:read` only (no products permission). */
  async listStockLevels(
    principal: Principal,
    input: Parameters<InventoryController["listStockLevels"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:read");
    if (denied) return denied;
    return this.inventory.listStockLevels(input);
  }

  /**
   * Wave 3a-2 T3-C: the staff stock history. `inventory:read` is checked FIRST; only then, and only for a
   * productId + variantId filter, is the product's full current variant set read ONCE to decide the sole-variant hint
   * (R6). Missing catalog data never broadens null-variant history; a request can never set the hint itself.
   */
  async listAdjustments(
    principal: Principal,
    input: Omit<Parameters<InventoryController["listAdjustments"]>[0], "soleVariantId">,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:read");
    if (denied) return denied;
    let soleVariantId: string | null = null;
    if (input.productId !== undefined && input.variantId !== undefined) {
      const variants = await this.stockProductVariants.find(input.tenantId, input.productId);
      const only = variants !== null && variants.length === 1 ? variants[0] : undefined;
      soleVariantId = only !== undefined && only.id === input.variantId ? only.id : null;
    }
    // assigned last: nothing in `input` can override the facade's own decision
    return this.inventory.listAdjustments({ ...input, soleVariantId });
  }

  async registerWarehouse(
    principal: Principal,
    input: Parameters<WarehouseController["register"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "warehouse:register");
    if (denied) return denied;
    return this.warehouse.register(input);
  }

  async listWarehouses(
    principal: Principal,
    input: Parameters<WarehouseController["list"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "inventory:read");
    if (denied) return denied;
    return this.warehouse.list(input);
  }

  async deactivateWarehouse(
    principal: Principal,
    input: Parameters<WarehouseController["deactivate"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "warehouse:deactivate");
    if (denied) return denied;
    return this.warehouse.deactivate(input);
  }
}
