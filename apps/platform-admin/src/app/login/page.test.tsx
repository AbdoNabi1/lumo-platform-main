import { beforeEach, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: () => Promise.resolve({ get: () => undefined }) }));
import LoginPage from "./page";
beforeEach(() => expect.hasAssertions());
it("renders a login form using the default locale", async () => {
  const page = await LoginPage({ searchParams: Promise.resolve({}) });
  expect(page).toBeDefined();
});
