import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { MFA_CHALLENGE_COOKIE } from "@/lib/auth/mfa-cookies";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { VerifyCodeForm } from "./verify-code-form";
export const metadata = { referrer: "no-referrer" };
export default async function Page({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly error?: string; readonly return_to?: string }>;
}) {
  const { error, return_to: returnTo } = await searchParams;
  if (error === "expired") redirect("/login?error=expired");
  const jar = await cookies();
  if (!jar.get(MFA_CHALLENGE_COOKIE)?.value) redirect("/login");
  const locale = jar.get(LOCALE_COOKIE)?.value;
  return (
    <VerifyCodeForm
      error={error}
      returnTo={returnTo}
      t={dictionaryFor(isLocale(locale) ? locale : DEFAULT_LOCALE).login}
    />
  );
}
