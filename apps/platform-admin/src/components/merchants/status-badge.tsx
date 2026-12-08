import type { ComponentProps, ReactElement } from "react";
import { Badge } from "@platform/ui";
import type { MerchantStatus } from "@/lib/platform/merchant-status";

type BadgeVariant = NonNullable<ComponentProps<typeof Badge>["variant"]>;

/** Semantic colours fixed by the design system: success = healthy, warning = needs attention, destructive = ended. */
export function statusBadgeVariant(status: MerchantStatus): BadgeVariant {
  switch (status) {
    case "active":
      return "success";
    case "suspended":
      return "warning";
    case "cancelled":
      return "destructive";
  }
}

/** A merchant's status as a coloured pill; the label arrives translated. */
export function StatusBadge({
  status,
  label,
}: {
  readonly status: MerchantStatus;
  readonly label: string;
}): ReactElement {
  return <Badge variant={statusBadgeVariant(status)}>{label}</Badge>;
}
