import { beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryOutboxStore,
  isRollbackJournal,
  type RollbackJournal,
} from "./in-memory-outbox-store";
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

function journal(): RollbackJournal & { readonly rollback: () => void } {
  const undo: Array<() => void> = [];
  return {
    onRollback: (fn) => undo.push(fn),
    rollback: () => {
      for (const fn of undo.reverse()) fn();
    },
  };
}

describe("InMemoryOutboxStore snapshot/remove and scoped rollback", () => {
  it("snapshot returns a copy", async () => {
    const store = new InMemoryOutboxStore();
    await store.append([entry("a")], undefined);
    const snapshot = store.snapshot();
    await store.append([entry("b")], undefined);
    expect(snapshot.map((e) => e.id)).toEqual(["a"]);
    expect(store.snapshot().map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("remove drops exactly the named entries and keeps order and published markers of the rest", async () => {
    const store = new InMemoryOutboxStore();
    const b = entry("b");
    await store.append([entry("a"), b, entry("c")], undefined);
    await store.markPublished(["a"], "2026-12-02T10:00:02.000Z");

    store.remove([b, entry("missing")]);

    expect(store.snapshot().map((e) => [e.id, e.status])).toEqual([
      ["a", "published"],
      ["c", "pending"],
    ]);
    expect((await store.fetchPending(10)).map((e) => e.id)).toEqual(["c"]);
  });

  it("isRollbackJournal accepts only objects with an onRollback function", () => {
    expect(isRollbackJournal(journal())).toBe(true);
    expect([undefined, null, {}, "tx", { onRollback: 1 }].some(isRollbackJournal)).toBe(false);
  });

  it("an append through a journal is undone on rollback, and only that append", async () => {
    const store = new InMemoryOutboxStore();
    const mine = journal();
    const other = journal();
    await store.append([entry("mine-1")], mine);
    await store.append([entry("theirs")], other);
    await store.append([entry("mine-2")], mine);
    await store.append([entry("plain")], undefined);

    mine.rollback();

    expect(store.snapshot().map((e) => e.id)).toEqual(["theirs", "plain"]);
    other.rollback();
    expect(store.snapshot().map((e) => e.id)).toEqual(["plain"]);
  });

  it("a rollback removes its own entries by identity even when another append used the same entry id", async () => {
    const store = new InMemoryOutboxStore();
    const mine = journal();
    await store.append([entry("same-id")], undefined);
    await store.append([entry("same-id")], mine);

    mine.rollback();

    expect(store.snapshot()).toHaveLength(1);
  });

  it("an append without a journal is never undone", async () => {
    const store = new InMemoryOutboxStore();
    await store.append([entry("a")], {});
    await store.append([entry("b")], undefined);
    expect(store.snapshot().map((e) => e.id)).toEqual(["a", "b"]);
  });
});
