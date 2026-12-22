import { beforeEach, describe, expect, it } from "vitest";
import {
  acceptFingerprint,
  beginPending,
  createFingerprint,
  discardPending,
  intentFingerprint,
  readPending,
  settlePending,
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
    expect(await readPending(storage, other)).toMatchObject({ status: "invalid" });
    expect(await beginPending(storage, other, "f", accept, mint)).toMatchObject({
      status: "invalid",
    });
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
    expect(await readPending(storage, scope)).toMatchObject({ status: "invalid" });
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
      expect(discardPending(storage, at, "key-1")).toEqual({ status: "cleared" });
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
    expect(discardPending(null, scope, "key-1")).toEqual({ status: "unavailable" });
    expect(await beginPending(storage, scope, null, accept, mint)).toEqual({
      status: "unavailable",
    });
    expect(keys).toBe(0);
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

/* -- fix round 2, G1: a refusal says nothing about a call that has not finished -------------------------------- */

/** A proven success, and the one refusal that is as final: the accept was already decided. */
const PROOF = [
  ["a proven success", DONE],
  ["an observed stored decision", refusal("clear", true)],
] as const;
/** Answers that only say "not by this call". */
const NEGATIVE = [
  ["a refusal", refusal("clear_if_new", true)],
  ["an unsent completion", UNSENT],
] as const;

/** Another owner of the same tab storage: a reload, a second drawer. */
function reread(): PendingStorage {
  const { data } = storage;
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("settlePending on positive final proof", () => {
  it.each(PROOF)("removes the record with its key on %s, after any starts", async (_n, state) => {
    const first = await start(createScope, "f");
    await start(createScope, "f");
    expect(settlePending(storage, createScope, first, state)).toMatchObject({ status: "cleared" });
    expect(await storedKey()).toBeUndefined();
  });

  it.each([...PROOF, ...NEGATIVE])("leaves a replacement alone on a late %s", async (_n, state) => {
    const old = await start(createScope, "f");
    discardPending(storage, createScope, old.key);
    const next = await start(createScope, "g");
    expect(settlePending(storage, createScope, old, state)).toMatchObject({ status: "kept" });
    expect(await storedKey()).toBe(next.key);
  });
});

describe("settlePending on a negative answer or nothing sent", () => {
  it.each(NEGATIVE)(
    "drops a sole fresh record on %s, and the next start mints",
    async (_n, state) => {
      const only = await start(createScope, "f");
      expect(settlePending(storage, createScope, only, state)).toMatchObject({ status: "cleared" });
      expect(await start(createScope, "f")).toMatchObject({ key: "key-2", reused: false });
    },
  );

  // the review's reproduction: two calls with key K, one refused while the other is still on its way
  it.each(NEGATIVE)("keeps K when %s answers the first of two starts first", async (_n, state) => {
    const first = await start(createScope, "f");
    const second = await start(createScope, "f");
    expect(settlePending(storage, createScope, first, state)).toMatchObject({ status: "kept" });
    expect(await start(createScope, "f")).toMatchObject({ key: first.key, reused: true });
    expect(settlePending(storage, createScope, second, state)).toMatchObject({ status: "kept" });
    expect(await storedKey()).toBe(first.key);
  });

  it.each(NEGATIVE)("keeps K when %s answers the newer start first", async (_n, state) => {
    const first = await start(createScope, "f");
    const second = await start(createScope, "f");
    expect(settlePending(storage, createScope, second, state)).toMatchObject({ status: "kept" });
    expect(await start(createScope, "f")).toMatchObject({ key: first.key, reused: true });
    expect(settlePending(storage, createScope, first, state)).toMatchObject({ status: "kept" });
  });

  it.each(NEGATIVE)("keeps K when a second owner re-read the slot, on %s", async (_n, state) => {
    const first = await start(createScope, "f");
    const other = reread();
    const read = await readPending(other, createScope);
    expect(read).toMatchObject({ status: "found", record: { key: first.key } });
    const second = await beginPending(other, createScope, "f", undefined, mint);
    if (second.status !== "ready") throw new Error(second.status);
    expect(settlePending(other, createScope, second, state)).toMatchObject({ status: "kept" });
    expect(settlePending(storage, createScope, first, state)).toMatchObject({ status: "kept" });
    expect(await start(createScope, "f")).toMatchObject({ key: first.key });
  });

  it("keeps K through a lost sibling and a refusal, until a success with K", async () => {
    const lost = await start(createScope, "f");
    const refused = await start(createScope, "f");
    expect(settlePending(storage, createScope, lost, refusal("keep", true))).toMatchObject({
      status: "kept",
    });
    expect(
      settlePending(storage, createScope, refused, refusal("clear_if_new", true)),
    ).toMatchObject({
      status: "kept",
    });
    const retry = await start(createScope, "f");
    expect(retry.key).toBe(lost.key);
    expect(settlePending(storage, createScope, retry, DONE)).toMatchObject({ status: "cleared" });
    expect(await storedKey()).toBeUndefined();
  });

  it.each([
    ["says it reused the record", { reused: true, start: 1 }],
    ["is not the first start", { reused: false, start: 2 }],
  ])("removes nothing for a hold that %s", async (_n, hold) => {
    const only = await start(createScope, "f");
    const state = refusal("clear_if_new", true);
    expect(settlePending(storage, createScope, { ...only, ...hold }, state)).toMatchObject({
      status: "kept",
    });
    expect(await storedKey()).toBe(only.key);
  });

  it("keeps the record after an unknown result, an unreadable slot or a storage that fails", async () => {
    const only = await start(createScope, "f");
    expect(settlePending(storage, createScope, only, refusal("keep", true))).toMatchObject({
      status: "kept",
    });
    expect(settlePending(storage, createScope, only, { status: "idle" })).toMatchObject({
      status: "kept",
    });
    storage.setItem(storageKey(createScope), "not json");
    expect(settlePending(storage, createScope, only, DONE)).toMatchObject({ status: "kept" });
    expect(storage.getItem(storageKey(createScope))).toBe("not json");
    expect(settlePending(null, createScope, only, DONE)).toMatchObject({ status: "unavailable" });
  });

  it("refuses a restored record that does not count its starts", async () => {
    await start(createScope, "f");
    const record = JSON.parse(storage.getItem(storageKey(createScope))!) as { starts?: number };
    delete record.starts;
    storage.setItem(storageKey(createScope), JSON.stringify(record));
    expect(await readPending(storage, createScope)).toMatchObject({ status: "invalid" });
  });
});

/* -- T4b commit 0: was another start of the SAME key known? (only the wording depends on it) ------------------- */

describe("settlePending reports another start of the same key", () => {
  const ANSWERS = [
    ["a plain denial", refusal("keep", true)],
    ["a refusal", refusal("clear_if_new", true)],
    ["an unsent completion", UNSENT],
    ["a success", DONE],
  ] as const;

  it.each(ANSWERS)("says no for a sole fresh start on %s", async (_n, state) => {
    const only = await start(createScope, "f");
    expect(settlePending(storage, createScope, only, state)).toMatchObject({ shared: false });
  });

  it.each(ANSWERS)("says yes for the hold that reused the record, on %s", async (_n, state) => {
    await start(createScope, "f");
    const second = await start(createScope, "f");
    expect(settlePending(storage, createScope, second, state)).toMatchObject({ shared: true });
  });

  it.each(ANSWERS)("says yes for a first hold another start took up, on %s", async (_n, state) => {
    const first = await start(createScope, "f");
    await start(createScope, "f");
    expect(settlePending(storage, createScope, first, state)).toMatchObject({ shared: true });
  });

  it.each([
    ["is gone", (): void => storage.data.clear()],
    [
      "was replaced, even by one with two starts",
      (): void => {
        const key = storageKey(createScope);
        const record = JSON.parse(storage.getItem(key)!) as Record<string, unknown>;
        storage.setItem(key, JSON.stringify({ ...record, key: "other", starts: 2 }));
      },
    ],
    ["cannot be parsed", (): void => storage.setItem(storageKey(createScope), "not json")],
  ])("takes no proof of another start from a slot that %s", async (_n, change) => {
    const only = await start(createScope, "f");
    change();
    for (const [, state] of ANSWERS) {
      expect(settlePending(storage, createScope, only, state)).toMatchObject({ shared: false });
    }
  });

  it("answers from the hold alone when the storage cannot be used", async () => {
    const only = await start(createScope, "f");
    const state = refusal("clear_if_new", true);
    expect(settlePending(null, createScope, only, state)).toEqual({
      status: "unavailable",
      shared: false,
    });
    expect(settlePending(null, createScope, { ...only, reused: true }, state)).toMatchObject({
      shared: true,
    });
    const broken: PendingStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(settlePending(broken, createScope, only, refusal("keep", true))).toMatchObject({
      shared: false,
    });
  });
});

describe("discardPending removes only the record a person was shown", () => {
  it("leaves a slot that now holds another key", async () => {
    const shown = await start(createScope, "f");
    discardPending(storage, createScope, shown.key);
    const next = await start(createScope, "g");
    expect(discardPending(storage, createScope, shown.key)).toEqual({ status: "kept" });
    expect(await storedKey()).toBe(next.key);
    expect(discardPending(storage, createScope, next.key)).toEqual({ status: "cleared" });
    expect(storage.data.size).toBe(0);
  });

  it("removes an unreadable record only as it was read", async () => {
    storage.setItem(storageKey(createScope), "not json");
    const read = await readPending(storage, createScope);
    if (read.status !== "invalid") throw new Error(read.status);
    storage.setItem(storageKey(createScope), "other junk");
    expect(discardPending(storage, createScope, read.observed)).toEqual({ status: "kept" });
    storage.setItem(storageKey(createScope), "not json");
    expect(discardPending(storage, createScope, read.observed)).toEqual({ status: "cleared" });
  });

  it("answers `kept` for an empty slot and `unavailable` for a storage that fails", () => {
    expect(discardPending(storage, createScope, "key-1")).toEqual({ status: "kept" });
    const broken: PendingStorage = {
      getItem: () => "x",
      setItem: () => undefined,
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(discardPending(broken, createScope, "x")).toEqual({ status: "unavailable" });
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
      expect(await readPending(storage, createScope)).toMatchObject({ status: "invalid" });
      expect(await beginPending(storage, createScope, "f", undefined, mint)).toMatchObject({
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

/* -- fix round 2, G4: a stored scope is data, not a typed value -------------------------------------------------- */

const SCOPE_FIELDS = [
  "tenantId",
  "principalId",
  "orderId",
  "returnId",
  "operation",
  "lineRef",
] as const;

describe("a stored scope of the wrong types", () => {
  const full: PendingScope = { ...scope, operation: "inspection", lineRef: LINE_A };

  async function damaged(field: (typeof SCOPE_FIELDS)[number], value: unknown) {
    await start(full, "f");
    const record = JSON.parse(storage.getItem(storageKey(full))!) as {
      scope: Record<string, unknown>;
    };
    if (value === undefined) delete record.scope[field];
    else record.scope[field] = value;
    storage.setItem(storageKey(full), JSON.stringify(record));
  }

  it.each(SCOPE_FIELDS)("reads as invalid, never throws, for %s", async (field) => {
    const text = full[field] as string;
    for (const value of [[text], 7, { id: text }, undefined]) {
      await damaged(field, value);
      expect([value, await readPending(storage, full)]).toEqual([
        value,
        expect.objectContaining({ status: "invalid" }),
      ]);
      expect(await beginPending(storage, full, "f", undefined, mint)).toMatchObject({
        status: "invalid",
      });
      storage.data.clear();
    }
  });

  it.each(["tenantId", "principalId", "orderId", "operation"] as const)(
    "reads as invalid for a null %s",
    async (field) => {
      await damaged(field, null);
      expect(await readPending(storage, full)).toMatchObject({ status: "invalid" });
    },
  );

  it("still reads a create's scope, which has no return and no line", async () => {
    await start(createScope, "f");
    expect(await readPending(storage, createScope)).toMatchObject({ status: "found" });
  });
});
