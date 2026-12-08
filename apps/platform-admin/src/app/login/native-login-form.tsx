import { Button, Card, CardContent, Input, Label } from "@platform/ui";
import { BrandMark } from "@/components/brand-mark";
import type { Dictionary } from "@/messages/en";
export function NativeLoginForm({
  error,
  returnTo,
  t,
}: {
  readonly error: string | undefined;
  readonly returnTo: string | undefined;
  readonly t: Dictionary["login"];
}) {
  const errors: Readonly<Record<string, string>> = {
    invalid: t.errors.invalid,
    unavailable: t.errors.unavailable,
    limited: t.errors.limited,
    mfa: t.errors.mfa,
    expired: t.errors.expired,
    not_platform: t.errors.notPlatform,
  };
  const message =
    error !== undefined &&
    Object.prototype.hasOwnProperty.call(errors, error) &&
    typeof errors[error] === "string"
      ? errors[error]
      : undefined;
  return (
    <main className="lumo-canvas flex min-h-dvh items-center justify-center px-4">
      <Card className="w-full max-w-sm">
        <CardContent className="pt-8">
          <div className="mb-6 flex items-center gap-2.5">
            <BrandMark />
            <span>{t.brand}</span>
          </div>
          <p>{t.subtitle}</p>
          {message !== undefined && <p role="alert">{message}</p>}
          <form action="/auth/native-login" method="post" className="flex flex-col gap-4">
            <input type="hidden" name="return_to" value={returnTo ?? "/"} />
            <Label htmlFor="email">{t.email}</Label>
            <Input id="email" name="email" type="email" autoComplete="username" required />
            <Label htmlFor="password">{t.password}</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
            <Button type="submit">{t.submit}</Button>
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
