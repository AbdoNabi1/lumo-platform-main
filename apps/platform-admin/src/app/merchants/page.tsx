import { cookies } from "next/headers";
import { AppShell } from "@/components/app-shell";
import { getCurrentUser } from "@/lib/auth/current-user";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

/** Merchants: the shell and a heading. Task 7 fills it with the searchable list. */
export default async function MerchantsPage() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();

  return (
    <AppShell t={t} locale={locale} activeNavId="merchants" user={user}>
      <h1 className="text-foreground text-3xl font-semibold tracking-tight">{t.nav.merchants}</h1>
    </AppShell>
  );
}
