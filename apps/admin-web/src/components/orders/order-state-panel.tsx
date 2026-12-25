import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeftIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";

/** The explicit state a fulfilment screen shows when it cannot render the real thing: never a blank page, never a redirect loop. */
export function OrderStatePanel({
  icon,
  message,
  note,
  backLabel,
  backHref = "/orders",
}: {
  readonly icon: ReactNode;
  readonly message: string;
  /** Said under it: what to check when the screen that held a warning is gone. */
  readonly note?: string | undefined;
  readonly backLabel: string;
  readonly backHref?: string;
}) {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 py-12">
      <Card>
        <CardContent className="text-muted-foreground flex flex-col items-center gap-4 px-4 py-12 text-center sm:px-5">
          {icon}
          <p role="note">{message}</p>
          {note !== undefined && <p>{note}</p>}
          <Button variant="outline" asChild>
            <Link href={backHref}>
              <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
              {backLabel}
            </Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
