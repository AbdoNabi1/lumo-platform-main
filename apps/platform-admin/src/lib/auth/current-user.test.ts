import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  redirect: vi.fn(() => {
    throw new Error("redirect");
  }),
}));
vi.mock("./session", () => ({ readSession: mocks.read }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
import { getCurrentUser } from "./current-user";
beforeEach(() => {
  expect.hasAssertions();
  vi.clearAllMocks();
});
it("redirects unsigned users", async () => {
  mocks.read.mockResolvedValue(null);
  await expect(getCurrentUser()).rejects.toThrow("redirect");
  expect(mocks.redirect).toHaveBeenCalledWith("/login");
});
it("maps the session to the shell user", async () => {
  mocks.read.mockResolvedValue({ email: "ada@example.test", principalId: "id" });
  expect(await getCurrentUser()).toEqual({
    name: "ada@example.test",
    role: "Platform admin",
    initials: "AD",
  });
});
