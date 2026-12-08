import type { ReactElement } from "react";
import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeftIcon, LockIcon } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { DomainsList } from "@/components/merchant-360/domains-list";
import { FactsGrid } from "@/components/merchant-360/facts-grid";
import { ProfileCard } from "@/components/merchant-360/profile-card";
import { SetupProgress } from "@/components/merchant-360/setup-progress";
import { ModeOffPanel } from "@/components/states/mode-off-panel";
import { ErrorPanel, StatePanel } from "@/components/states/state-panel";
import { isPlatformModeOff } from "@/lib/api/client";
import { getMerchant360 } from "@/lib/api/platform";
import { getCurrentUser } from "@/lib/auth/current-user";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

/**
 * Merchant 360: one merchant's profile, account holder, domains, store facts and setup progress,
 * read on the server from the runtime. Read-only; every fact is its value, its "ok but empty"
 * text or an explicit "not available", never a guessed zero.
 *
 * A malformed id (the runtime answers 422 for one it cannot even route) is the same as an unknown
 * one to the reader — there is no such merchant — so both end in the not-found page.
 */
export default async function MerchantPage({
  params,
}: {
  readonly params: Promise<{ readonly merchantId: string }>;
}) {
  const { merchantId } = await params;
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const [user, result] = await Promise.all([getCurrentUser(), getMerchant360(merchantId)]);

  if (result.outcome === "not_found") notFound();
  if (result.outcome === "error" && result.status === 422) notFound();

  let title: ReactElement | string = t.nav.merchants;
  let body: ReactElement;
  if (result.outcome === "ok") {
    const { profile, owner, domains, facts, setup } = result.data;
    title = <bdi dir="auto">{profile.name}</bdi>;
    body = (
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <ProfileCard profile={profile} owner={owner} locale={locale} t={t} />
          <FactsGrid facts={facts} locale={locale} t={t} />
        </div>
        <div className="space-y-6">
          <SetupProgress setup={setup} locale={locale} t={t} />
          <DomainsList domains={domains} t={t} />
        </div>
      </div>
    );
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
    <AppShell t={t} locale={locale} activeNavId="merchant" user={user}>
      <div className="space-y-6">
        <header className="space-y-2">
          <Link
            href="/merchants"
            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 text-sm underline-offset-4 hover:underline"
          >
            <ArrowLeftIcon aria-hidden="true" className="size-4 rtl:rotate-180" />
            {t.merchant360.backToMerchants}
          </Link>
          <h1 className="text-foreground text-3xl font-semibold tracking-tight">{title}</h1>
          <p className="text-muted-foreground text-base">{t.merchant360.description}</p>
        </header>
        {body}
      </div>
    </AppShell>
  );
}
