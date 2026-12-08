import type { ReactElement } from "react";
import Link from "next/link";
import { SearchIcon } from "lucide-react";
import { Button, Input, Label, NativeSelect } from "@platform/ui";
import { MERCHANT_STATUSES, merchantStatusLabel } from "@/lib/platform/merchant-status";
import type { MerchantStatus } from "@/lib/platform/merchant-status";
import type { Dictionary } from "@/messages/en";

/**
 * The merchants search: a plain `GET /merchants` form. The browser submits `q` and `status` as the
 * query string and the server page reads them — no client fetch and no client component. It
 * deliberately carries no `after`/`stack`: a new search starts on page 1.
 */
export function MerchantsToolbar({
  t,
  q,
  status,
}: {
  readonly t: Dictionary;
  readonly q?: string;
  readonly status?: MerchantStatus;
}): ReactElement {
  const labels = t.merchants.toolbar;
  const filtered = (q !== undefined && q !== "") || status !== undefined;
  return (
    <form
      method="get"
      action="/merchants"
      role="search"
      className="flex flex-col gap-3 sm:flex-row sm:items-end"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Label htmlFor="merchants-q">{labels.searchLabel}</Label>
        <Input
          id="merchants-q"
          name="q"
          type="search"
          defaultValue={q ?? ""}
          maxLength={200}
          placeholder={labels.searchPlaceholder}
          autoComplete="off"
        />
      </div>
      <div className="flex flex-col gap-1.5 sm:w-48">
        <Label htmlFor="merchants-status">{labels.statusLabel}</Label>
        <NativeSelect id="merchants-status" name="status" defaultValue={status ?? ""}>
          <option value="">{labels.allStatuses}</option>
          {MERCHANT_STATUSES.map((value) => (
            <option key={value} value={value}>
              {merchantStatusLabel(t, value)}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit">
          <SearchIcon aria-hidden="true" />
          {labels.submit}
        </Button>
        {filtered ? (
          <Button asChild variant="ghost">
            <Link href="/merchants">{labels.clear}</Link>
          </Button>
        ) : null}
      </div>
    </form>
  );
}
