"use client";
import { useState } from "react";
import Link from "next/link";
import { Button, Card, CardContent, Input, Label } from "@platform/ui";
import { AuthCodeInput, useAuthCode } from "@/components/auth/auth-code-input";
import { BrandMark } from "@/components/brand-mark";
import type { Dictionary } from "@/messages/en";
export function VerifyCodeForm({
  error,
  returnTo,
  t,
}: {
  readonly error: string | undefined;
  readonly returnTo: string | undefined;
  readonly t: Dictionary["login"];
}) {
  const [backup, setBackup] = useState(false);
  const code = useAuthCode();
  const errors: Readonly<Record<string, string>> = t.verify.errors;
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
          <p>{backup ? t.verify.backupSubtitle : t.verify.subtitle}</p>
          {message !== undefined && <p role="alert">{message}</p>}
          <form
            action="/auth/native-login/verify"
            method="post"
            onSubmit={(event) => {
              if (!backup && !code.ready) event.preventDefault();
            }}
          >
            <input type="hidden" name="return_to" value={returnTo ?? "/"} />
            <Label htmlFor="code">{backup ? t.verify.backupLabel : t.verify.codeLabel}</Label>
            {backup ? (
              <Input id="code" name="code" required maxLength={32} autoComplete="off" />
            ) : (
              <AuthCodeInput
                id="code"
                name="code"
                code={code}
                hint={t.verify.hint}
                keyWarning={t.verify.keyWarning}
                required
              />
            )}
            <Button type="submit" disabled={!backup && !code.ready}>
              {t.verify.submit}
            </Button>
          </form>
          <button type="button" aria-pressed={backup} onClick={() => setBackup((value) => !value)}>
            {backup ? t.verify.useApp : t.verify.useBackup}
          </button>
          <Link href="/login">{t.verify.back}</Link>
        </CardContent>
      </Card>
    </main>
  );
}
