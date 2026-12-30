import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MutationResult } from "@/lib/api/client";
import { createWithHandle, type NewHandleInput } from "./new-handle";

const ATTEMPT = "abcdefgh12345678";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ok: MutationResult<{ id: string }> = { outcome: "ok", data: { id: "1" } };
const taken: MutationResult<{ id: string }> = {
  outcome: "conflict",
  message: "A category with this slug already exists",
  retryable: false,
};
const lost: MutationResult<{ id: string }> = { outcome: "error", message: "fetch failed" };

const create = vi.fn<(handle: string, key: string) => Promise<MutationResult<{ id: string }>>>();
const run = (input: Partial<NewHandleInput> = {}) =>
  createWithHandle(
    { kind: "category", typed: "", name: "أحذية", attempt: ATTEMPT, ...input },
    create,
  );
const sent = (n: number) => create.mock.calls[n] ?? ["", ""];

beforeEach(() => {
  expect.hasAssertions();
  create.mockReset();
  create.mockResolvedValue(ok);
});

describe("createWithHandle", () => {
  it("sends a typed handle as it is, once, with a fresh key each time", async () => {
    create.mockResolvedValue(taken);
    expect(await run({ typed: "my-shoes" })).toBe(taken);
    await run({ typed: "my-shoes" });
    expect(create.mock.calls.map(([handle]) => handle)).toEqual(["my-shoes", "my-shoes"]);
    expect(sent(0)[1]).toMatch(UUID);
    expect(sent(1)[1]).not.toBe(sent(0)[1]);
  });

  it("makes a handle from the kind for an Arabic name, and from the Latin part of a mixed one", async () => {
    await run();
    expect(sent(0)[0]).toMatch(/^category-[0-9a-f]{6}$/);
    expect(sent(0)[1]).toMatch(UUID);
    await run({ name: "أحذية Nike Air" });
    expect(sent(1)[0]).toBe("nike-air");
  });

  it("gives the same handle and key when the same form is sent again after a lost answer", async () => {
    create.mockResolvedValue(lost);
    expect(await run()).toBe(lost);
    await run();
    expect(create).toHaveBeenCalledTimes(2);
    expect(sent(1)).toEqual(sent(0));
  });

  it.each([
    ["another form", { attempt: "zzzzzzzz12345678" }],
    ["another name", { name: "شنط" }],
    ["another parent", { rest: "parent-1" }],
    ["another kind", { kind: "brand" }],
  ] as const)("gives %s its own key", async (_what, change) => {
    await run();
    await run(change);
    expect(sent(1)[1]).not.toBe(sent(0)[1]);
    expect(sent(1)[0]).not.toBe(sent(0)[0]);
  });

  it("draws again while the handle is taken, three times at most", async () => {
    create.mockResolvedValueOnce(taken).mockResolvedValueOnce(ok);
    expect(await run({ name: "Shoes" })).toBe(ok);
    expect(sent(0)[0]).toBe("shoes");
    expect(sent(1)[0]).toMatch(/^shoes-[0-9a-f]{6}$/);
    expect(sent(1)[1]).not.toBe(sent(0)[1]);

    create.mockClear();
    create.mockResolvedValue(taken);
    expect(await run()).toBe(taken);
    expect(create).toHaveBeenCalledTimes(4);
    expect(new Set(create.mock.calls.map(([handle]) => handle)).size).toBe(4);
  });

  it("does not draw again while the first send is still running, or for another conflict", async () => {
    create.mockResolvedValue({ outcome: "conflict", message: "in flight", retryable: true });
    await run();
    expect(create).toHaveBeenCalledTimes(1);
    create.mockResolvedValue({ outcome: "conflict", message: "MENU_LIMIT: 50" });
    await run({ isTaken: (message) => message.startsWith("MENU_HANDLE_TAKEN") });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("never gives a reserved handle, and leaves room for a menu's 60 characters", async () => {
    await run({ kind: "menu", name: "Footer", reserved: ["footer"] });
    expect(sent(0)[0]).toMatch(/^footer-[0-9a-f]{6}$/);
    create.mockResolvedValue(taken);
    await run({ kind: "menu", name: "long name ".repeat(12) });
    for (const [handle] of create.mock.calls) {
      expect(handle.length).toBeLessThanOrEqual(60);
      expect(handle).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });

  it.each([undefined, "", "short", "<script>12345678", 7])(
    "makes an attempt of its own when the form sent %s",
    async (attempt) => {
      await run({ attempt });
      await run({ attempt });
      expect(sent(0)[0]).toMatch(/^category-[0-9a-f]{6}$/);
      expect(sent(1)[1]).not.toBe(sent(0)[1]);
    },
  );
});
