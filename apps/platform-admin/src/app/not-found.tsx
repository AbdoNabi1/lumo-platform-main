import { cookies } from "next/headers";
import Link from "next/link";
import { CompassIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import { DEFAULT_LOCALE, dictionaryFor, directionFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

/**
 * Not-found page. Shell-less on purpose: it runs without a session read, so it cannot know who is
 * signed in, and it must render for a signed-out visitor too. A centred card like `error.tsx`.
 */
export default async function NotFound() {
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
            className="bg-primary-subtle text-primary-subtle-foreground flex size-12 items-center justify-center rounded-2xl"
            aria-hidden="true"
          >
            <CompassIcon className="size-6" />
          </span>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            {t.notFound.title}
          </h1>
          <p className="text-muted-foreground text-sm">{t.notFound.body}</p>
          <Button asChild>
            <Link href="/">{t.notFound.backToOverview}</Link>
          </Button>
        </CardContent>
      </Card>
    </main>
  );
}
