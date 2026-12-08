import type { ReactElement } from "react";
import { cookies } from "next/headers";
import Link from "next/link";
import { AlertTriangleIcon, LockIcon, SearchXIcon, StoreIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { MerchantsTable } from "@/components/merchants/merchants-table";
import { MerchantsToolbar } from "@/components/merchants/merchants-toolbar";
import { CursorPagination } from "@/components/states/cursor-pagination";
import { ModeOffPanel } from "@/components/states/mode-off-panel";
import { ErrorPanel, StatePanel } from "@/components/states/state-panel";
import { isPlatformModeOff } from "@/lib/api/client";
import {
  listMerchants,
  type ListMerchantsParams,
  type PlatformMerchantPage,
} from "@/lib/api/platform";
import { getCurrentUser } from "@/lib/auth/current-user";
import { formatNumber } from "@/lib/format";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE, type Locale } from "@/lib/i18n";
import { isMerchantStatus } from "@/lib/platform/merchant-status";
import type { Dictionary } from "@/messages/en";

/** The runtime refuses a longer search term (422); the search box allows no more either. */
const MAX_SEARCH_CODE_POINTS = 200;

type RawParams = Readonly<Record<string, string | string[] | undefined>>;

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Only values the API accepts survive: a blank or unknown parameter is as good as absent. */
function readQuery(raw: RawParams): ListMerchantsParams {
  const q = [...(firstValue(raw["q"])?.trim() ?? "")].slice(0, MAX_SEARCH_CODE_POINTS).join("");
  const status = firstValue(raw["status"]);
  const after = firstValue(raw["after"]);
  return {
    ...(q === "" ? {} : { q }),
    ...(isMerchantStatus(status) ? { status } : {}),
    ...(after === undefined || after === "" ? {} : { after }),
  };
}

/**
 * The first page of the list the reader was on: the same search and status filter, but no cursor
 * (`after`, `stack`). Only the sanitised values are kept, so an invalid status or blank search
 * is dropped and this address can never take the reader back into the same refusal.
 */
function firstPageHref(params: ListMerchantsParams): string {
  const query = new URLSearchParams();
  if (params.q !== undefined) query.set("q", params.q);
  if (params.status !== undefined) query.set("status", params.status);
  const search = query.toString();
  return search === "" ? "/merchants" : `/merchants?${search}`;
}

function MerchantsContent({
  params,
  page,
  locale,
  t,
}: {
  readonly params: ListMerchantsParams;
  readonly page: PlatformMerchantPage;
  readonly locale: Locale;
  readonly t: Dictionary;
}): ReactElement {
  const onLaterPage = params.after !== undefined;
  const filtered = params.q !== undefined || params.status !== undefined;
  const toolbar = <MerchantsToolbar t={t} q={params.q} status={params.status} />;

  // Page 1 with no rows is an empty result; a later page with no rows keeps the frame (and
  // Previous) so the reader is never stranded on a blank page.
  if (page.items.length === 0 && !onLaterPage) {
    return (
      <>
        {toolbar}
        {filtered ? (
          <StatePanel
            icon={<SearchXIcon aria-hidden="true" className="size-6" />}
            message={t.merchants.empty.noMatch}
          />
        ) : (
          <StatePanel
            icon={<StoreIcon aria-hidden="true" className="size-6" />}
            message={t.merchants.empty.none}
          />
        )}
      </>
    );
  }

  return (
    <>
      {toolbar}
      <p className="text-muted-foreground text-sm">
        {t.merchants.total.replace("{count}", formatNumber(locale, page.total))}
      </p>
      <Card className="overflow-hidden">
        <CardContent className="px-0 pb-0 sm:px-0 sm:pb-0">
          <MerchantsTable items={page.items} locale={locale} t={t} />
        </CardContent>
      </Card>
      <CursorPagination
        hasNextPage={page.pageInfo.hasNextPage}
        endCursor={page.pageInfo.endCursor}
        labels={t.pagination}
      />
    </>
  );
}

/**
 * Merchants: the searchable, filterable, cursor-paged list, read on the server from the runtime. The
 * search is a plain GET form, so `q`, `status` and the cursor all live in the URL.
 */
export default async function MerchantsPage({
  searchParams,
}: {
  readonly searchParams: Promise<RawParams>;
}) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const params = readQuery(await searchParams);
  const [user, result] = await Promise.all([getCurrentUser(), listMerchants(params)]);

  let body: ReactElement;
  if (result.outcome === "ok") {
    body = <MerchantsContent params={params} page={result.data} locale={locale} t={t} />;
  } else if (isPlatformModeOff(result)) {
    body = <ModeOffPanel title={t.states.modeOff.title} body={t.states.modeOff.body} />;
  } else if (result.outcome === "unauthorized") {
    body = (
      <StatePanel
        icon={<LockIcon aria-hidden="true" className="size-5" />}
        message={t.states.unauthorized}
      />
    );
  } else if (result.outcome === "error" && result.status === 422) {
    // The runtime refused the address (for example a hand-edited cursor): retrying the same address
    // cannot help, so offer page 1 of the same filters instead.
    body = (
      <Card>
        <CardContent className="text-muted-foreground flex flex-col items-center gap-3 px-4 py-12 text-center text-base sm:px-5">
          <AlertTriangleIcon aria-hidden="true" className="size-5" />
          <p role="note">{t.merchants.badRequest}</p>
          <Button asChild variant="outline" size="sm">
            <Link href={firstPageHref(params)}>{t.merchants.firstPage}</Link>
          </Button>
        </CardContent>
      </Card>
    );
  } else {
    body = <ErrorPanel message={t.states.loadFailed} retryLabel={t.states.tryAgain} />;
  }

  return (
    <AppShell t={t} locale={locale} activeNavId="merchants" user={user}>
      <div className="space-y-6">
        <header>
          <h1 className="text-foreground text-3xl font-semibold tracking-tight">
            {t.nav.merchants}
          </h1>
          <p className="text-muted-foreground mt-1 text-base">{t.merchants.description}</p>
        </header>
        {body}
      </div>
    </AppShell>
  );
}
