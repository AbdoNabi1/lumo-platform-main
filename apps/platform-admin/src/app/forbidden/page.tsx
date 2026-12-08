import { cookies } from "next/headers";
import { ShieldAlertIcon } from "lucide-react";
import { Card, CardContent } from "@platform/ui";
import { SignOutLink } from "@/components/sign-out-link";
import { DEFAULT_LOCALE, dictionaryFor, directionFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

/**
 * Where the middleware (Task 6) redirects a signed-in account that is not allowed to use the
 * platform admin (for example a platform viewer). Exempt from the role check itself so it can never
 * redirect-loop into itself. Shell-less on purpose: such a token makes `readSession()` return null,
 * so a shell would bounce the visitor to the sign-in page. The only action offered is signing out.
 */
export default async function ForbiddenPage() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);

  return (
    <main
      dir={directionFor(locale)}
      className="lumo-canvas flex min-h-dvh items-center justify-center px-4"
    >
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col items-center gap-4 py-10 text-center">
          <span
            className="bg-destructive-subtle text-destructive-subtle-foreground flex size-12 items-center justify-center rounded-2xl"
            aria-hidden="true"
          >
            <ShieldAlertIcon className="size-6" />
          </span>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            {t.forbidden.title}
          </h1>
          <p className="text-muted-foreground text-sm">{t.forbidden.body}</p>
          <SignOutLink label={t.forbidden.signOut} />
        </CardContent>
      </Card>
    </main>
  );
}
