import { beforeEach, describe, expect, it } from "vitest";
import {
  acceptFingerprint,
  beginPending,
  createFingerprint,
  discardPending,
  intentFingerprint,
  readPending,
  settlePending,
  shouldClearPending,
  storageKey,
  type PendingAttempt,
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

describe("beginPending / readPending / discardPending", () => {
  it("keeps ONE key for the same intent and restores it", async () => {
    const fingerprint = await print();
    expect(await beginPending(storage, scope, fingerprint, accept, mint)).toEqual({
      status: "ready",
      key: "key-1",
      reused: false,
      start: 1,
    });
    expect(await beginPending(storage, scope, fingerprint, accept, mint)).toEqual({
      status: "ready",
      key: "key-1",
      reused: true,
      start: 2,
    });
    expect(await readPending(storage, scope)).toEqual({
      status: "found",
      record: { v: 1, scope, key: "key-1", fingerprint, starts: 2, accept },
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
      expect(discardPending(storage, at)).toEqual({ status: "cleared" });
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
      start: 1,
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
    expect(discardPending(null, scope)).toEqual({ status: "unavailable" });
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

/* -- fix round 1, F1: one slot, one key; a settlement belongs to the attempt that started it -------------------- */

const createScope: PendingScope = { ...scope, returnId: null, operation: "create" };

const DONE = { status: "success" } as const;
const refusal = (pending: "keep" | "clear" | "clear_if_new", sent: boolean) => ({
  status: "error" as const,
  message: "m",
  fieldErrors: {},
  kind: "refused" as const,
  pending,
  sent,
});
const UNSENT = refusal("keep", false);

async function start(at: PendingScope, fingerprint: string): Promise<PendingAttempt> {
  const begun = await beginPending(storage, at, fingerprint, undefined, mint);
  if (begun.status !== "ready") throw new Error(begun.status);
  return begun;
}

const storedKey = async (at: PendingScope = createScope): Promise<string | undefined> => {
  const read = await readPending(storage, at);
  return read.status === "found" ? read.record.key : undefined;
};

describe("simultaneous starts", () => {
  it("of the same intent converge on ONE key", async () => {
    const both = await Promise.all([
      beginPending(storage, createScope, "f", undefined, mint),
      beginPending(storage, createScope, "f", undefined, mint),
    ]);
    expect(both).toEqual([
      { status: "ready", key: "key-1", reused: false, start: 1 },
      { status: "ready", key: "key-1", reused: true, start: 2 },
    ]);
    expect(keys).toBe(1);
    expect(await storedKey()).toBe("key-1");
  });

  it.each(["create", "accept-decision"] as const)(
    "of two different %s intents give one key and one mismatch",
    async (operation) => {
      const at = { ...scope, operation };
      const fingerprint = await print();
      const other = { ...accept, expectedVersion: 4 };
      const [first, second] = await Promise.all([
        beginPending(storage, at, fingerprint, accept, mint),
        beginPending(storage, at, await print(other), other, mint),
      ]);
      const winner = first.status === "ready" ? first : second;
      const loser = first.status === "ready" ? second : first;
      expect(winner).toMatchObject({ status: "ready", key: "key-1", reused: false });
      expect(loser).toMatchObject({ status: "mismatch", record: { key: "key-1" } });
      expect(keys).toBe(1);
    },
  );

  it("give up, and write nothing, when the slot never stops changing", async () => {
    let reads = 0;
    let writes = 0;
    const restless: PendingStorage = {
      getItem: () => `{"v":1,"n":${++reads}}`,
      setItem: () => void (writes += 1),
      removeItem: () => undefined,
    };
    expect(await beginPending(restless, createScope, "f", undefined, mint)).toEqual({
      status: "unavailable",
    });
    expect(writes).toBe(0);
    expect(keys).toBe(0);
    expect(reads).toBeLessThan(40);
  });
});

describe("settlePending", () => {
  it.each([
    ["success", DONE],
    ["a settling refusal", refusal("clear", true)],
  ])("removes its own record on %s, even after a second start reused it", async (_n, state) => {
    const first = await start(createScope, "f");
    await start(createScope, "f");
    expect(settlePending(storage, createScope, first, state)).toEqual({ status: "cleared" });
    expect(await storedKey()).toBeUndefined();
  });

  it.each([
    ["success", DONE],
    ["a settling refusal", refusal("clear", true)],
    ["an unsent completion", UNSENT],
  ])("leaves a replacement alone on a late %s", async (_n, state) => {
    const old = await start(createScope, "f");
    discardPending(storage, createScope);
    const next = await start(createScope, "g");
    expect(next.key).not.toBe(old.key);
    expect(settlePending(storage, createScope, old, state)).toEqual({ status: "kept" });
    expect(await storedKey()).toBe(next.key);
  });

  it("keeps the record when the first start was never sent but a second one reused its key", async () => {
    const first = await start(createScope, "f");
    const second = await start(createScope, "f");
    expect(settlePending(storage, createScope, first, UNSENT)).toEqual({ status: "kept" });
    expect(settlePending(storage, createScope, second, UNSENT)).toEqual({ status: "kept" });
    expect(await storedKey()).toBe("key-1");
  });

  it("drops an unsent record nobody else has taken up", async () => {
    const only = await start(createScope, "f");
    expect(settlePending(storage, createScope, only, UNSENT)).toEqual({ status: "cleared" });
    expect(await storedKey()).toBeUndefined();
  });

  it("keeps the record after an unknown result, an unreadable slot or a storage that fails", async () => {
    const only = await start(createScope, "f");
    expect(settlePending(storage, createScope, only, refusal("keep", true))).toEqual({
      status: "kept",
    });
    storage.setItem(storageKey(createScope), "not json");
    expect(settlePending(storage, createScope, only, DONE)).toEqual({ status: "kept" });
    expect(storage.getItem(storageKey(createScope))).toBe("not json");
    expect(settlePending(null, createScope, only, DONE)).toEqual({ status: "unavailable" });
  });

  it("refuses a restored record that does not count its starts", async () => {
    await start(createScope, "f");
    const record = JSON.parse(storage.getItem(storageKey(createScope))!) as { starts?: number };
    delete record.starts;
    storage.setItem(storageKey(createScope), JSON.stringify(record));
    expect(await readPending(storage, createScope)).toEqual({ status: "invalid" });
  });
});

/* -- fix round 1, F2: one key format for posted, restored and minted keys ---------------------------------------- */

const BAD_KEYS: [string, string][] = [
  ["blank", "   "],
  ["padded at the front", " key-1"],
  ["padded at the end", "key-1 "],
  ["an inner space", "key 1"],
  ["a tab", "key\t1"],
  ["a line break", "key-1\n"],
  ["a control character", "key\u00001"],
  ["not header-safe", "مفتاح"],
  ["too long", "k".repeat(201)],
];

describe("the key format", () => {
  it.each(BAD_KEYS)(
    "calls a restored key that is %s invalid and never replaces it",
    async (_n, key) => {
      await start(createScope, "f");
      const record = JSON.parse(storage.getItem(storageKey(createScope))!) as { key: string };
      storage.setItem(storageKey(createScope), JSON.stringify({ ...record, key }));
      expect(await readPending(storage, createScope)).toEqual({ status: "invalid" });
      expect(await beginPending(storage, createScope, "f", undefined, mint)).toEqual({
        status: "invalid",
      });
      expect(keys).toBe(1);
    },
  );

  it.each(BAD_KEYS)("reports a minted key that is %s and writes nothing", async (_n, key) => {
    expect(await beginPending(storage, createScope, "f", undefined, () => key)).toEqual({
      status: "unavailable",
    });
    expect(storage.data.size).toBe(0);
  });

  it("takes 200 visible characters unchanged", async () => {
    const key = `!~${"k".repeat(198)}`;
    expect(await beginPending(storage, createScope, "f", undefined, () => key)).toMatchObject({
      status: "ready",
      key,
    });
    expect(await storedKey()).toBe(key);
  });
});

/* -- fix round 1, F5: `clear_if_new` clears only for the submit that created the record --------------------------- */

describe("clear_if_new", () => {
  const PRE_REPLAY = refusal("clear_if_new", true);

  it("drops a record only for the submit that wrote it", () => {
    expect(shouldClearPending(PRE_REPLAY, false)).toBe(true);
    expect(shouldClearPending(PRE_REPLAY, true)).toBe(false);
  });

  it("keeps the key of a reused record, and of one a later start took up", async () => {
    const first = await start(createScope, "f");
    const second = await start(createScope, "f");
    expect(settlePending(storage, createScope, second, PRE_REPLAY)).toEqual({ status: "kept" });
    expect(settlePending(storage, createScope, first, PRE_REPLAY)).toEqual({ status: "kept" });
    expect(await storedKey()).toBe("key-1");
  });

  it("drops a fresh record nobody else holds", async () => {
    const only = await start(createScope, "f");
    expect(settlePending(storage, createScope, only, PRE_REPLAY)).toEqual({ status: "cleared" });
  });
});
