import { beforeEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { SetupAtLogin } from "./setup-at-login";
beforeEach(() => expect.hasAssertions());
it("starts setup without putting the challenge in client state", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValue(Response.json({ error: "unavailable" }, { status: 503 }));
  vi.stubGlobal("fetch", fetcher);
  render(<SetupAtLogin returnTo="/" t={en.login} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(en.login.setup.errors.unavailable);
  expect(fetcher.mock.calls[0]?.[0]).toBe("/auth/native-login/setup/start");
  vi.unstubAllGlobals();
});
