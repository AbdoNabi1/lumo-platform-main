import type { ReactElement, ReactNode } from "react";
import { AlertTriangleIcon } from "lucide-react";
import { Card, CardContent } from "@platform/ui";
import { RetryButton } from "./retry-button";

/**
 * A centred message card for an empty or failed region (adapted from admin-web's local `StatePanel`
 * in `app/orders/page.tsx`). Server component; the icon and message arrive ready-made.
 */
export function StatePanel({
  icon,
  message,
}: {
  readonly icon: ReactNode;
  readonly message: string;
}): ReactElement {
  return (
    <Card>
      <CardContent className="text-muted-foreground flex flex-col items-center gap-2 px-4 py-16 text-center text-base sm:px-5">
        {icon}
        <p role="note">{message}</p>
      </CardContent>
    </Card>
  );
}

/**
 * The "could not load" card (adapted from admin-web's `DashboardError`): the message and a Try again
 * button. Never a number, never a fallback: a reader must not mistake a failure for a result.
 */
export function ErrorPanel({
  message,
  retryLabel,
}: {
  readonly message: string;
  readonly retryLabel: string;
}): ReactElement {
  return (
    <Card>
      <CardContent className="text-muted-foreground flex flex-col items-center gap-3 px-4 py-12 text-center text-base sm:px-5">
        <AlertTriangleIcon aria-hidden="true" className="size-5" />
        <p role="note">{message}</p>
        <RetryButton label={retryLabel} />
      </CardContent>
    </Card>
  );
}
