import type { ReactElement } from "react";
import { PowerOffIcon } from "lucide-react";
import { Card, CardContent } from "@platform/ui";

/**
 * Shown when the runtime answers `PLATFORM_MODE_OFF` (single-store mode): the platform dashboard
 * has nothing to read there. States the situation plainly; no retry button (trying again cannot
 * change the mode) and no numbers.
 */
export function ModeOffPanel({
  title,
  body,
}: {
  readonly title: string;
  readonly body: string;
}): ReactElement {
  return (
    <Card>
      <CardContent className="text-muted-foreground flex flex-col items-center gap-3 px-4 py-16 text-center sm:px-5">
        <PowerOffIcon aria-hidden="true" className="size-6" />
        <h2 className="text-foreground text-xl font-semibold tracking-tight">{title}</h2>
        <p role="note" className="max-w-md text-base">
          {body}
        </p>
      </CardContent>
    </Card>
  );
}
