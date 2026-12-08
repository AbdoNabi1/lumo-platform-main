import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { MFA_SETUP_COOKIE } from "@/lib/auth/mfa-cookies";
import { safeReturnTo } from "@/lib/auth/safe-return-to";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { SetupAtLogin } from "./setup-at-login";
export const metadata = { referrer: "no-referrer" };
export default async function Page({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly error?: string; readonly return_to?: string }>;
}) {
  const { error, return_to: returnTo } = await searchParams;
  if (error === "expired") redirect("/login?error=expired");
  const jar = await cookies();
  if (!jar.get(MFA_SETUP_COOKIE)?.value) redirect("/login");
  const locale = jar.get(LOCALE_COOKIE)?.value;
  return (
    <SetupAtLogin
      returnTo={safeReturnTo(returnTo, "http://localhost")}
      t={dictionaryFor(isLocale(locale) ? locale : DEFAULT_LOCALE).login}
    />
  );
}
