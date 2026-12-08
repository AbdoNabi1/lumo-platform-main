import type { ReactElement } from "react";
import Link from "next/link";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@platform/ui";
import type { PlatformMerchantRow } from "@/lib/api/platform";
import { formatUtcDateTime } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { merchantStatusLabel } from "@/lib/platform/merchant-status";
import type { Dictionary } from "@/messages/en";
import { StatusBadge } from "./status-badge";

const COLUMN_COUNT = 5;

/**
 * One page of merchants. Every merchant-supplied string (name, slug, account holder email) sits in
 * `<bdi dir="auto">` so an Arabic name inside an English row (or the reverse) keeps its own
 * direction. An empty page keeps the frame and says so: the reader can still go back.
 */
export function MerchantsTable({
  items,
  locale,
  t,
  label,
}: {
  readonly items: readonly PlatformMerchantRow[];
  readonly locale: Locale;
  readonly t: Dictionary;
  /** The table's accessible name when it is not the plain merchants list (e.g. "Newest merchants"). */
  readonly label?: string;
}): ReactElement {
  const labels = t.merchants.table;
  return (
    <Table aria-label={label ?? labels.label}>
      <TableHeader>
        <TableRow>
          <TableHead>{labels.name}</TableHead>
          <TableHead>{labels.slug}</TableHead>
          <TableHead>{labels.owner}</TableHead>
          <TableHead>{labels.status}</TableHead>
          <TableHead>{labels.created}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.length === 0 ? (
          <TableRow>
            <TableCell colSpan={COLUMN_COUNT} className="text-muted-foreground py-10 text-center">
              {labels.emptyPage}
            </TableCell>
          </TableRow>
        ) : (
          items.map((merchant) => (
            <TableRow key={merchant.id}>
              <TableCell className="font-medium">
                <Link
                  href={`/merchants/${merchant.id}`}
                  className="text-foreground hover:text-primary underline-offset-4 hover:underline"
                >
                  <bdi dir="auto">{merchant.name}</bdi>
                </Link>
              </TableCell>
              <TableCell className="text-muted-foreground">
                <bdi dir="auto">{merchant.slug}</bdi>
              </TableCell>
              <TableCell>
                {merchant.ownerEmail === null ? (
                  <span className="text-muted-foreground">{labels.noOwner}</span>
                ) : (
                  <bdi dir="auto">{merchant.ownerEmail}</bdi>
                )}
              </TableCell>
              <TableCell>
                <StatusBadge
                  status={merchant.status}
                  label={merchantStatusLabel(t, merchant.status)}
                />
              </TableCell>
              <TableCell className="text-muted-foreground whitespace-nowrap">
                <time dateTime={merchant.createdAt}>
                  {formatUtcDateTime(locale, merchant.createdAt)}
                </time>
              </TableCell>
            </TableRow>
          ))
        )}
      </TableBody>
    </Table>
  );
}
