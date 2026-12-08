import { cookies } from "next/headers";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { NativeLoginForm } from "./native-login-form";
export default async function LoginPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly error?: string; readonly return_to?: string }>;
}) {
  const { error, return_to: returnTo } = await searchParams;
  const locale = (await cookies()).get(LOCALE_COOKIE)?.value;
  const t = dictionaryFor(isLocale(locale) ? locale : DEFAULT_LOCALE);
  return <NativeLoginForm error={error} returnTo={returnTo} t={t.login} />;
}
