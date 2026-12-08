import { beforeEach, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";
import { NativeLoginForm } from "./native-login-form";
import { VerifyCodeForm } from "./verify/verify-code-form";

beforeEach(() => expect.hasAssertions());

it.each(
  [en, ar].flatMap((dictionary) =>
    [NativeLoginForm, VerifyCodeForm].map((Form) => ({ dictionary, Form })),
  ),
)("ignores unknown error codes", ({ dictionary, Form }) => {
  for (const error of ["__proto__", "constructor", "toString", "hasOwnProperty", "unknown-code"]) {
    const html = renderToStaticMarkup(<Form error={error} returnTo="/" t={dictionary.login} />);
    expect(html).not.toContain('role="alert"');
  }
});

it.each([en, ar])("shows each documented error in both forms", (dictionary) => {
  const login = dictionary.login.errors;
  for (const [error, message] of Object.entries({ ...login, not_platform: login.notPlatform })) {
    if (error === "notPlatform") continue;
    const html = renderToStaticMarkup(
      <NativeLoginForm error={error} returnTo="/" t={dictionary.login} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain(message.replaceAll("'", "&#x27;"));
  }
  for (const [error, message] of Object.entries(dictionary.login.verify.errors)) {
    const html = renderToStaticMarkup(
      <VerifyCodeForm error={error} returnTo="/" t={dictionary.login} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain(message.replaceAll("'", "&#x27;"));
  }
});
