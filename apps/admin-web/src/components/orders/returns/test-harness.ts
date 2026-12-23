import { act } from "@testing-library/react";
/**
 * Wave 3b-1b-3 — what the returns screen tests share: a tab storage that survives unmount (and can be made to fail), a
 * deferred server answer, and an order with two lines. Test-only.
 */
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import { LINE_A, LINE_B, ORDER_ID } from "@/lib/returns/test-fixtures";

export interface FakeStorage {
  readonly data: Map<string, string>;
  /** When true every access throws, as a browser that refuses storage does. */
  broken: boolean;
  /** The methods that throw while the others still work. */
  readonly failing: Set<"getItem" | "setItem" | "removeItem">;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

/** Puts a fresh fake behind `window.sessionStorage`; it lives until the next call, whatever unmounts. */
export function installStorage(): FakeStorage {
  const data = new Map<string, string>();
  const failing: FakeStorage["failing"] = new Set();
  const guard = (method: "getItem" | "setItem" | "removeItem") => {
    if (storage.broken || failing.has(method)) throw new Error("storage refused");
  };
  const storage: FakeStorage = {
    data,
    broken: false,
    failing,
    getItem: (key) => (guard("getItem"), data.get(key) ?? null),
    setItem: (key, value) => (guard("setItem"), void data.set(key, value)),
    removeItem: (key) => (guard("removeItem"), void data.delete(key)),
    clear: () => data.clear(),
  };
  Object.defineProperty(window, "sessionStorage", { configurable: true, get: () => storage });
  return storage;
}

/** The single pending record, parsed. */
export function onlyRecord(storage: FakeStorage): { key: string; starts: number } {
  const all = [...storage.data.values()];
  if (all.length !== 1) throw new Error(`expected one record, found ${all.length}`);
  return JSON.parse(all[0]!) as { key: string; starts: number };
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  /** Resolves once the server call has taken this answer. */
  readonly taken: Promise<void>;
  take(): Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  let took!: () => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const taken = new Promise<void>((yes) => {
    took = yes;
  });
  return { promise, taken, take: () => (took(), promise), resolve, reject };
}

/** The digests that are out, while a file watches them. */
const inFlight = new Set<Promise<unknown>>();
let watching = false;
/** Node's own, taken before any test can fake the timers. */
const nextTurn = globalThis.setImmediate;

/** Counts every digest from its start to its answer; what is returned puts `digest` back as it was. */
export function watchDigests(): () => void {
  const subtle = globalThis.crypto.subtle;
  const own = Object.getOwnPropertyDescriptor(subtle, "digest");
  const digest = subtle.digest.bind(subtle);
  inFlight.clear();
  watching = true;
  Object.defineProperty(subtle, "digest", {
    configurable: true,
    writable: true,
    value: (...args: Parameters<SubtleCrypto["digest"]>) => {
      const answer = digest(...args);
      inFlight.add(answer);
      const done = () => void inFlight.delete(answer);
      void answer.then(done, done);
      return answer;
    },
  });
  return () => {
    watching = false;
    inFlight.clear();
    if (own === undefined) delete (subtle as { digest?: unknown }).digest;
    else Object.defineProperty(subtle, "digest", own);
  };
}

/** Call once at the top of a test file that uses `digestsSettled`. */
export function trackDigests(): void {
  let restore: (() => void) | undefined;
  beforeAll(() => {
    restore = watchDigests();
  });
  // one that a test left unanswered is not waited for by the next
  beforeEach(() => inFlight.clear());
  afterAll(() => restore?.());
}

/**
 * Resolves once no digest is out and what waited for one has run. A send waits for its digest, so before "nothing was
 * sent, written or removed" this lets a send that should not happen arrive and fail the test. A digest a test holds
 * back (`holdDigest`) is counted only from when it is let through.
 */
export async function digestsSettled(): Promise<void> {
  if (!watching) throw new Error("trackDigests() was not called in this file");
  do {
    await act(async () => {
      await Promise.allSettled([...inFlight]);
      // a turn of the event loop: all that waited for them has run, up to its next wait
      await new Promise<void>((resolve) => nextTurn(resolve));
    });
    // what followed may have started another
  } while (inFlight.size > 0);
}

/** The next digest waits until released: the gap in which another owner of the tab can act. */
export function holdDigest(): {
  readonly held: Promise<void>;
  /** Lets the digest finish and whatever waits on it run on. */
  release(): Promise<void>;
} {
  const subtle = globalThis.crypto.subtle;
  const digest = subtle.digest.bind(subtle);
  let release!: () => void;
  let started!: () => void;
  let finished!: () => void;
  const done = new Promise<void>((yes) => (finished = yes));
  const gate = new Promise<void>((yes) => (release = yes));
  const held = new Promise<void>((yes) => (started = yes));
  vi.spyOn(subtle, "digest").mockImplementationOnce(async (algorithm, data) => {
    started();
    await gate;
    const result = await digest(algorithm, data);
    finished();
    return result;
  });
  return {
    held,
    release: async () => {
      release();
      await done;
      // one turn of the event loop, after every microtask the digest set off
      await new Promise((yes) => setTimeout(yes, 0));
    },
  };
}

export const ORDER = {
  id: ORDER_ID,
  orderNumber: "1001",
  currency: "EGP",
  items: [
    { id: LINE_A, productId: "product-a", name: "Mug", variantTitle: null, quantity: 2 },
    { id: LINE_B, productId: "product-b", name: "Plate", variantTitle: null, quantity: 1 },
  ],
};

export function returnableLine(ref: string, available: number, ordered = 2, blocked = false) {
  return {
    orderItemRef: ref,
    productRef: ref === LINE_A ? "product-a" : "product-b",
    variantRef: null,
    ordered,
    committed: ordered - available,
    available,
    blocked,
  };
}

let heldRead: { operation: string; wait: Promise<void>; read?: Promise<unknown> } | null = null;

/** For a `readPending` mock: the slot is read now, and a held read hands over what it saw only on release. */
export async function gatedRead<T>(operation: string, read: Promise<T>): Promise<T> {
  const held = heldRead?.operation === operation ? heldRead : null;
  if (held !== null) {
    held.read = read;
    heldRead = null;
  }
  const seen = await read;
  await held?.wait;
  return seen;
}

/** Holds the next read of that operation's slot; what is returned lets it go, stale by then. */
export function holdNextRead(operation: string): () => Promise<void> {
  let release!: () => void;
  const hold: NonNullable<typeof heldRead> = {
    operation,
    wait: new Promise<void>((yes) => (release = yes)),
  };
  heldRead = hold;
  return () =>
    act(async () => {
      release();
      // the read may still be on its digest: it has to have arrived for what follows to mean anything
      await hold.read;
      await new Promise((yes) => setTimeout(yes, 0));
    });
}
