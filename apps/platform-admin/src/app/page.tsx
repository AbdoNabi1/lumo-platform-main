import { cookies } from "next/headers";
import { AppShell, type CurrentUser } from "@/components/app-shell";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

// Replaced by getCurrentUser() in Task 6.
const NO_SESSION_YET: CurrentUser = { name: "—", role: "—", initials: "·" };

/** Overview: the shell and a heading. Task 7 fills it with the platform counts. */
export default async function OverviewPage() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);

  return (
    <AppShell t={t} locale={locale} activeNavId="overview" user={NO_SESSION_YET}>
      <h1 className="text-foreground text-3xl font-semibold tracking-tight">{t.nav.overview}</h1>
    </AppShell>
  );
}
