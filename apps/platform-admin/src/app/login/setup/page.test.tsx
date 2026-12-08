import { beforeEach, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({ cookies: () => Promise.resolve({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
}));
import Page from "./page";
beforeEach(() => expect.hasAssertions());
it("redirects without a setup challenge", async () => {
  await expect(Page({ searchParams: Promise.resolve({}) })).rejects.toThrow("/login");
});
