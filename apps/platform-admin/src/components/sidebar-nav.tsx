import type { ReactElement } from "react";
import Link from "next/link";
import { cn, focusRingInset } from "@platform/ui";
import { isNavItemActive, PRIMARY_NAV, type NavItem } from "./navigation";
import type { Dictionary } from "@/messages/en";

interface NavLinkProps {
  readonly item: NavItem;
  readonly t: Dictionary;
  readonly activeId: string;
  /** Tablet rail: labels collapse to icons, so the accessible name stays in an `sr-only` label. */
  readonly collapsible: boolean;
}

const rowBase = cn(
  "group relative flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm",
  "duration-(--duration-fast) transition-[background-color,color] ease-out",
  focusRingInset,
);

/** One top-level item. The current page (or the page whose section this is) is a white row. */
function NavLink({ item, t, activeId, collapsible }: NavLinkProps): ReactElement {
  const label = item.label(t);
  const { Icon } = item;
  const active = isNavItemActive(item, activeId);

  return (
    <li>
      <Link
        href={item.href}
        aria-current={active ? "page" : undefined}
        className={cn(
          rowBase,
          "flex-1 font-medium",
          active
            ? "bg-card text-foreground font-semibold shadow-sm"
            : "text-secondary-foreground hover:bg-card/60 hover:text-foreground",
          collapsible && "max-lg:justify-center max-lg:px-2 lg:justify-start",
        )}
      >
        <Icon className="size-[18px] shrink-0" aria-hidden="true" />
        <span className={cn("flex-1 truncate", collapsible && "max-lg:sr-only")}>{label}</span>
      </Link>
    </li>
  );
}

interface SidebarNavProps {
  readonly t: Dictionary;
  readonly activeId: string;
  /** True in the tablet rail, false in the mobile drawer (which always shows labels). */
  readonly collapsible?: boolean;
}

/**
 * The navigation shared by the desktop sidebar, the tablet icon rail and the mobile drawer: one
 * `<nav>` landmark with `aria-current="page"` on the active item.
 */
export function SidebarNav({ t, activeId, collapsible = false }: SidebarNavProps): ReactElement {
  return (
    <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-3">
      <nav aria-label={t.nav.primary}>
        <ul className="flex flex-col gap-0.5">
          {PRIMARY_NAV.map((item) => (
            <NavLink
              key={item.id}
              item={item}
              t={t}
              activeId={activeId}
              collapsible={collapsible}
            />
          ))}
        </ul>
      </nav>
    </div>
  );
}
