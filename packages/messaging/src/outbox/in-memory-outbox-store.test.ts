import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryOutboxStore } from "./in-memory-outbox-store";
import type { OutboxEntry } from "./outbox-entry";

beforeEach(() => {
  expect.hasAssertions();
});

function entry(id: string, status: OutboxEntry["status"] = "pending"): OutboxEntry {
  return {
    id,
    topic: "t",
    key: "k",
    contentType: "application/json",
    payload: new Uint8Array([1]),
    headers: {},
    status,
    createdAt: "2026-12-02T10:00:00.000Z",
    publishedAt: status === "published" ? "2026-12-02T10:00:01.000Z" : null,
  };
}

describe("InMemoryOutboxStore snapshot/restore", () => {
  it("snapshot returns a copy", async () => {
    const store = new InMemoryOutboxStore();
    await store.append([entry("a")], undefined);
    const snapshot = store.snapshot();
    await store.append([entry("b")], undefined);
    expect(snapshot.map((e) => e.id)).toEqual(["a"]);
    expect(store.snapshot().map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("restore replaces the entries with a snapshot", async () => {
    const store = new InMemoryOutboxStore();
    await store.append([entry("a"), entry("b")], undefined);
    const snapshot = store.snapshot();
    await store.markPublished(["a"], "2026-12-02T10:00:02.000Z");
    await store.append([entry("c")], undefined);

    store.restore(snapshot);

    expect(store.snapshot().map((e) => [e.id, e.status])).toEqual([
      ["a", "pending"],
      ["b", "pending"],
    ]);
    expect((await store.fetchPending(10)).map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("restore after a failed append drops the appended entries", async () => {
    const store = new InMemoryOutboxStore();
    await store.append([entry("a")], undefined);
    const snapshot = store.snapshot();
    await store.append([entry("b"), entry("c")], undefined);
    store.restore(snapshot);
    expect(store.snapshot().map((e) => e.id)).toEqual(["a"]);
    await store.append([entry("d")], undefined);
    expect(store.snapshot().map((e) => e.id)).toEqual(["a", "d"]);
  });
});
