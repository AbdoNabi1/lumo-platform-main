import { HouseIcon, StoreIcon, type LucideIcon } from "lucide-react";
import type { Dictionary } from "@/messages/en";

export interface NavItem {
  /** Matches the `activeNavId` a page passes to `AppShell`. */
  readonly id: string;
  readonly label: (t: Dictionary) => string;
  readonly href: string;
  readonly Icon: LucideIcon;
  /** Other pages that belong to this section without being listed (Merchant 360 → "merchants"). */
  readonly sectionIds?: readonly string[];
}

/** The platform admin's primary navigation: the overview and the merchants list. */
export const PRIMARY_NAV: readonly NavItem[] = [
  { id: "overview", label: (t) => t.nav.overview, href: "/", Icon: HouseIcon },
  {
    id: "merchants",
    label: (t) => t.nav.merchants,
    href: "/merchants",
    Icon: StoreIcon,
    sectionIds: ["merchant"],
  },
];

/** True when `activeId` is the item itself or one of the pages that belong to its section. */
export function isNavItemActive(item: NavItem, activeId: string): boolean {
  return item.id === activeId || (item.sectionIds ?? []).includes(activeId);
}
