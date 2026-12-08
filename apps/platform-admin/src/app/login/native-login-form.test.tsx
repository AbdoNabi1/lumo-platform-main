import { beforeEach, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { NativeLoginForm } from "./native-login-form";
beforeEach(() => expect.hasAssertions());
it("shows the localized login form and error", () => {
  render(<NativeLoginForm error="not_platform" returnTo="/" t={en.login} />);
  expect(screen.getByText(en.login.errors.notPlatform)).toBeInTheDocument();
  expect(screen.getByLabelText(en.login.email)).toBeInTheDocument();
});
