import type { ReactElement } from "react";
import { cookies } from "next/headers";
import Link from "next/link";
import { LockIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { MerchantsTable } from "@/components/merchants/merchants-table";
import { ModeOffPanel } from "@/components/states/mode-off-panel";
import { ErrorPanel, StatePanel } from "@/components/states/state-panel";
import { isPlatformModeOff } from "@/lib/api/client";
import { getOverview, type PlatformOverview } from "@/lib/api/platform";
import { getCurrentUser } from "@/lib/auth/current-user";
import { formatNumber } from "@/lib/format";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE, type Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";

/** One count from the overview DTO, in the viewer's digits. */
function Stat({ label, value }: { readonly label: string; readonly value: string }): ReactElement {
  return (
    <Card variant="kpi" role="group" aria-label={label}>
      <CardContent className="pt-4 sm:pt-5">
        <p className="text-muted-foreground text-sm">{label}</p>
        <p className="text-foreground mt-1 text-3xl font-semibold tabular-nums tracking-tight">
          {value}
        </p>
      </CardContent>
    </Card>
  );
}

function OverviewContent({
  overview,
  locale,
  t,
}: {
  readonly overview: PlatformOverview;
  readonly locale: Locale;
  readonly t: Dictionary;
}): ReactElement {
  const labels = t.overview;
  const stats: ReadonlyArray<readonly [string, number]> = [
    [labels.total, overview.total],
    [labels.active, overview.byStatus.active],
    [labels.suspended, overview.byStatus.suspended],
    [labels.cancelled, overview.byStatus.cancelled],
  ];
  return (
    <>
      <section aria-label={labels.statsLabel} className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {stats.map(([label, value]) => (
          <Stat key={label} label={label} value={formatNumber(locale, value)} />
        ))}
      </section>
      <Card>
        <CardHeader>
          <CardTitle as="h2">{labels.newestTitle}</CardTitle>
          <Button asChild variant="ghost" size="sm">
            <Link href="/merchants">{labels.viewAll}</Link>
          </Button>
        </CardHeader>
        <CardContent>
          {overview.newest.length === 0 ? (
            <p className="text-muted-foreground py-6 text-center">{labels.newestEmpty}</p>
          ) : (
            <MerchantsTable
              items={overview.newest}
              locale={locale}
              t={t}
              label={labels.newestTitle}
            />
          )}
        </CardContent>
      </Card>
    </>
  );
}

/**
 * Overview: merchant counts by status and the newest merchants, read on the server from the runtime.
 * Only what the API answered is shown: when it cannot answer there is a message, never a count.
 */
export default async function OverviewPage() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const [user, result] = await Promise.all([getCurrentUser(), getOverview()]);

  let body: ReactElement;
  if (result.outcome === "ok") {
    body = <OverviewContent overview={result.data} locale={locale} t={t} />;
  } else if (isPlatformModeOff(result)) {
    body = <ModeOffPanel title={t.states.modeOff.title} body={t.states.modeOff.body} />;
  } else if (result.outcome === "unauthorized") {
    body = (
      <StatePanel
        icon={<LockIcon aria-hidden="true" className="size-5" />}
        message={t.states.unauthorized}
      />
    );
  } else {
    body = <ErrorPanel message={t.states.loadFailed} retryLabel={t.states.tryAgain} />;
  }

  return (
    <AppShell t={t} locale={locale} activeNavId="overview" user={user}>
      <div className="space-y-6">
        <header>
          <h1 className="text-foreground text-3xl font-semibold tracking-tight">
            {t.nav.overview}
          </h1>
          <p className="text-muted-foreground mt-1 text-base">{t.overview.description}</p>
        </header>
        {body}
      </div>
    </AppShell>
  );
}
