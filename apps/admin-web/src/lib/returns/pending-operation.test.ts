import { beforeEach, describe, expect, it } from "vitest";
import {
  acceptFingerprint,
  beginPending,
  clearPending,
  createFingerprint,
  intentFingerprint,
  readPending,
  shouldClearPending,
  storageKey,
  type PendingScope,
  type PendingStorage,
} from "./pending-operation";
import { ITEM_1, LINE_A, LINE_B, ORDER_ID, RETURN_ID } from "./test-fixtures";

function memory(): PendingStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const scope: PendingScope = {
  tenantId: "tenant-1",
  principalId: "staff-1",
  orderId: ORDER_ID,
  returnId: RETURN_ID,
  operation: "accept-decision",
  lineRef: null,
};

let keys = 0;
const mint = () => `key-${++keys}`;
let storage: ReturnType<typeof memory>;

beforeEach(() => {
  expect.hasAssertions();
  keys = 0;
  storage = memory();
});

const accept = {
  expectedVersion: 3,
  lines: [{ ref: LINE_A, disposition: "restock" as const, itemId: ITEM_1 }],
};

async function print(value = accept): Promise<string> {
  return (await acceptFingerprint(RETURN_ID, value.expectedVersion, value.lines)) ?? "";
}

describe("fingerprints", () => {
  it("are canonical: line order and id case do not matter", async () => {
    const a = [
      { ref: LINE_A, disposition: "restock" as const, itemId: ITEM_1 },
      { ref: LINE_B, disposition: "discard" as const, itemId: null },
    ];
    const b = [a[1]!, { ...a[0]!, ref: LINE_A.toUpperCase(), itemId: ITEM_1.toUpperCase() }];
    const first = await acceptFingerprint(RETURN_ID, 3, a);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await acceptFingerprint(RETURN_ID.toUpperCase(), 3, b)).toBe(first);
  });

  it("change with the version, a disposition, a row or the return", async () => {
    const base = await print();
    expect(await print({ ...accept, expectedVersion: 4 })).not.toBe(base);
    expect(
      await print({ ...accept, lines: [{ ...accept.lines[0]!, disposition: "discard" as never }] }),
    ).not.toBe(base);
    expect(
      await print({ ...accept, lines: [{ ...accept.lines[0]!, itemId: null as never }] }),
    ).not.toBe(base);
    expect(await acceptFingerprint(ORDER_ID, 3, accept.lines)).not.toBe(base);
  });

  it("of a create cover ref, quantity, reason and note", async () => {
    const lines = [{ orderItemRef: LINE_A, quantity: 1, reasonCode: "d" }];
    const base = await createFingerprint(ORDER_ID, lines);
    expect(await createFingerprint(ORDER_ID, lines)).toBe(base);
    expect(await createFingerprint(ORDER_ID, [{ ...lines[0]!, quantity: 2 }])).not.toBe(base);
    expect(await createFingerprint(ORDER_ID, [{ ...lines[0]!, reasonNote: "n" }])).not.toBe(base);
    expect(await intentFingerprint(["a", true])).not.toBe(await intentFingerprint(["a", false]));
  });
});

describe("beginPending / readPending / clearPending", () => {
  it("keeps ONE key for the same intent and restores it", async () => {
    const fingerprint = await print();
    expect(await beginPending(storage, scope, fingerprint, accept, mint)).toEqual({
      status: "ready",
      key: "key-1",
      reused: false,
    });
    expect(await beginPending(storage, scope, fingerprint, accept, mint)).toEqual({
      status: "ready",
      key: "key-1",
      reused: true,
    });
    expect(await readPending(storage, scope)).toEqual({
      status: "found",
      record: { v: 1, scope, key: "key-1", fingerprint, accept },
    });
  });

  it("stores only the canonical choices: no note, no other property", async () => {
    const dirty = {
      expectedVersion: 3,
      lines: [{ ...accept.lines[0]!, note: "private words" } as never],
      token: "secret",
    };
    await beginPending(storage, scope, await print(), dirty, mint);
    const stored = [...storage.data.values()].join();
    expect(stored).not.toContain("private words");
    expect(stored).not.toContain("secret");
  });

  it.each(["tenantId", "principalId", "orderId", "returnId", "operation", "lineRef"] as const)(
    "is partitioned by %s",
    async (part) => {
      await beginPending(storage, scope, await print(), accept, mint);
      const other = { ...scope, [part]: part === "operation" ? "rma" : "other" } as PendingScope;
      expect(storageKey(other)).not.toBe(storageKey(scope));
      expect(await readPending(storage, other)).toEqual({ status: "none" });
    },
  );

  it("refuses a record copied under another scope", async () => {
    await beginPending(storage, scope, await print(), accept, mint);
    const other = { ...scope, principalId: "staff-2" };
    storage.setItem(storageKey(other), storage.getItem(storageKey(scope))!);
    expect(await readPending(storage, other)).toEqual({ status: "invalid" });
    expect(await beginPending(storage, other, "f", accept, mint)).toEqual({ status: "invalid" });
  });

  interface Stored {
    key?: string;
    accept?: { expectedVersion: number; lines: { disposition: string }[] };
  }

  it.each<[string, (record: Stored) => void]>([
    ["an edited choice", (r) => (r.accept!.lines[0]!.disposition = "discard")],
    ["an edited version", (r) => (r.accept!.expectedVersion = 9)],
    ["no choices", (r) => delete r.accept],
    ["no key", (r) => delete r.key],
  ])("refuses a restored accept record with %s", async (_name, damage) => {
    await beginPending(storage, scope, await print(), accept, mint);
    const record = JSON.parse(storage.getItem(storageKey(scope))!) as Stored;
    damage(record);
    storage.setItem(storageKey(scope), JSON.stringify(record));
    expect(await readPending(storage, scope)).toEqual({ status: "invalid" });
  });

  it.each(["create", "accept-decision"] as const)(
    "never rotates a pending %s by itself: a different intent is a mismatch until discarded",
    async (operation) => {
      const at = { ...scope, operation };
      const fingerprint = await print();
      await beginPending(storage, at, fingerprint, accept, mint);
      expect(await beginPending(storage, at, "another", accept, mint)).toMatchObject({
        status: "mismatch",
        record: { key: "key-1", fingerprint },
      });
      expect(keys).toBe(1);
      expect(clearPending(storage, at)).toEqual({ status: "cleared" });
      expect(await beginPending(storage, at, fingerprint, accept, mint)).toMatchObject({
        key: "key-2",
        reused: false,
      });
    },
  );

  it("rotates the key of any other operation when the intent is edited", async () => {
    const at = { ...scope, operation: "decision" as const };
    await beginPending(storage, at, "approve", undefined, mint);
    expect(await beginPending(storage, at, "reject", undefined, mint)).toEqual({
      status: "ready",
      key: "key-2",
      reused: false,
    });
  });

  it.each([
    ["no storage", null],
    [
      "a storage that cannot be read",
      {
        ...memory(),
        getItem: () => {
          throw new Error("blocked");
        },
      },
    ],
    [
      "a storage that cannot be written",
      {
        ...memory(),
        setItem: () => {
          throw new Error("quota");
        },
      },
    ],
  ])("reports %s and mints no usable key", async (_name, broken) => {
    expect(await beginPending(broken, scope, await print(), accept, mint)).toEqual({
      status: "unavailable",
    });
  });

  it("reports an unreadable or unclearable storage and a missing fingerprint", async () => {
    expect(await readPending(null, scope)).toEqual({ status: "unavailable" });
    expect(clearPending(null, scope)).toEqual({ status: "unavailable" });
    expect(await beginPending(storage, scope, null, accept, mint)).toEqual({
      status: "unavailable",
    });
    expect(keys).toBe(0);
  });
});

describe("shouldClearPending", () => {
  const error = (pending: "keep" | "clear", sent: boolean) => ({
    status: "error" as const,
    message: "m",
    fieldErrors: {},
    kind: "refused" as const,
    pending,
    sent,
  });

  it("drops the record on proven success and on a definitive refusal", () => {
    expect(shouldClearPending({ status: "success" }, true)).toBe(true);
    expect(shouldClearPending(error("clear", true), true)).toBe(true);
  });

  it("keeps it after an unknown result, and after an unsent retry of an earlier attempt", () => {
    expect(shouldClearPending(error("keep", true), false)).toBe(false);
    expect(shouldClearPending(error("keep", false), true)).toBe(false);
    expect(shouldClearPending({ status: "idle" }, false)).toBe(false);
  });

  it("drops a record this very attempt wrote when nothing was sent", () => {
    expect(shouldClearPending(error("keep", false), false)).toBe(true);
  });
});
