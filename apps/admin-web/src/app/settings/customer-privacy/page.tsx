import { cookies } from "next/headers";
import Link from "next/link";
import { AlertTriangleIcon, LockIcon } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CustomerPrivacyForm } from "@/components/settings/customer-privacy-form";
import { SettingsFrame } from "@/components/settings/settings-frame";
import { fetchTrackingSettings } from "@/lib/api/tracking-settings";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

/**
 * Tracking P2-D12 - Settings → Customer privacy: the switch for the storefront's cookie notice, and the
 * consent policy as a read-only line. Reading and saving both need the settings permission (admins);
 * anyone else sees the page's own "can't load" note, and a signed-in user who may only read gets the
 * form disabled. The API enforces every permission itself.
 */
export default async function CustomerPrivacyPage() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const copy = t.customerPrivacySettings;
  const [user, session, result] = await Promise.all([
    getCurrentUser(),
    readSession(),
    fetchTrackingSettings(),
  ]);
  const canEdit = highestRole(session?.roles ?? []) === "admin";

  return (
    <AppShell t={t} locale={locale} activeNavId="settings" user={user}>
      <SettingsFrame t={t} activeId="customer-privacy">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
          <header>
            <Link href="/settings" className="text-muted-foreground text-sm hover:underline">
              {copy.back}
            </Link>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight">{copy.title}</h1>
            <p className="text-muted-foreground mt-1 text-sm">{copy.subtitle}</p>
          </header>

          {result.outcome === "ok" ? (
            <CustomerPrivacyForm settings={result.settings} canEdit={canEdit} t={t} />
          ) : (
            <div role="note" className="text-muted-foreground flex items-center gap-2 text-sm">
              {result.outcome === "unauthorized" ? (
                <LockIcon aria-hidden="true" className="size-4" />
              ) : (
                <AlertTriangleIcon aria-hidden="true" className="size-4" />
              )}
              {result.outcome === "unauthorized" ? copy.unauthorized : copy.loadError}
            </div>
          )}
        </div>
      </SettingsFrame>
    </AppShell>
  );
}
