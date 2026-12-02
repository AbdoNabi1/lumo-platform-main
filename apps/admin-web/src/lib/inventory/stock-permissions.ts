/**
 * Which stock actions this staff member may take, decided on the server from the session's role so no
 * one sees a control the API would refuse (the API stays final). Same shape as `order-views.ts`'s
 * `orderActionPermissionsFor`: admin and operator may act, viewer, an unknown role and no role may not.
 */
export interface StockActionPermissions {
  /** `inventory:adjust` — Set to / Adjust by on the Inventory page. */
  readonly canAdjust: boolean;
  /** `inventory:receive` — receiving stock (the product editor's stock step). */
  readonly canReceive: boolean;
  /** `warehouse:register` / `warehouse:deactivate` — add and deactivate locations. */
  readonly canManageLocations: boolean;
  /** `inventory:reserve|release|commit|transfer` — the advanced id-based forms. */
  readonly canReserve: boolean;
}

export const NO_STOCK_ACTIONS: StockActionPermissions = {
  canAdjust: false,
  canReceive: false,
  canManageLocations: false,
  canReserve: false,
};

const ALL_STOCK_ACTIONS: StockActionPermissions = {
  canAdjust: true,
  canReceive: true,
  canManageLocations: true,
  canReserve: true,
};

export function stockActionPermissionsFor(role: string | undefined): StockActionPermissions {
  if (role !== "admin" && role !== "operator") return NO_STOCK_ACTIONS;
  return ALL_STOCK_ACTIONS;
}
