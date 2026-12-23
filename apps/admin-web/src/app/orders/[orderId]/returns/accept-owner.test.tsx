import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptIntent } from "@/components/orders/returns/accept-intent";
import { OperationShell } from "@/components/orders/returns/operation-shell";
import {
  digestsSettled,
  trackDigests,
  deferred,
  holdDigest,
  installStorage,
  type Deferred,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import { driftOf, unsettledOf } from "@/components/orders/returns/unsettled";
import { useReturnOperation } from "@/components/orders/returns/use-return-operation";
import type { PendingRecord } from "@/lib/returns/pending-operation";
import {
  ITEM_1,
  ITEM_2,
  LINE_A,
  ORDER_ID,
  OTHER_RETURN_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
  WAREHOUSE_ID,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";
import { acceptDecisionAction } from "./actions";

/*
 * T4b-2 checkpoint 1 — the accept in the shared owner, with the real action, guard and proof of answer; only the HTTP
 * client, the framework and the tab's storage are faked. The owner here is a bare one: the screen is checkpoint 2.
 */
const http = vi.hoisted(() => ({ get: vi.fn(), mutate: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ getAdminApi: http.get, mutateAdminApi: http.mutate }));
vi.mock("@/lib/api/orders", () => ({ fetchOrder: vi.fn() }));
// the account the owner's scope names is the one signed in
vi.mock("@/lib/auth/session", () => ({
  readSession: async () => ({ tenantId: "tenant-1", principalId: "staff-1", roles: ["admin"] }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "en" }) }) }));
const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));

const ops = en.returnOps;
const guard = en.returnGuard;
type Json = Record<string, unknown>;
type Offered = Parameters<typeof useReturnOperation>[0]["stillOffered"];

const IDENTITY = { tenantId: "tenant-1", principalId: "staff-1" };
const RESTOCK = { ref: LINE_A, disposition: "restock", itemId: ITEM_1 } as const;
const STORED = { expectedVersion: 3, lines: [RESTOCK] };
const BODY = {
  items: [{ orderItemRef: LINE_A, disposition: "restock", itemId: ITEM_1 }],
  expectedVersion: 3,
};

function Owner({
  version = 3,
  permitted = true,
  fresh = true,
  offered,
  seen,
}: {
  readonly version?: number;
  readonly permitted?: boolean;
  readonly fresh?: boolean;
  readonly offered?: Offered;
  readonly seen?: (handle: ReturnType<typeof useReturnOperation>) => void;
}) {
  const handle = useReturnOperation({
    operation: "accept-decision",
    identity: IDENTITY,
    orderId: ORDER_ID,
    returnId: RETURN_ID,
    version,
    allowed: permitted && fresh,
    action: acceptDecisionAction,
    t: en,
    successText: () => "accepted here",
    stillOffered: offered,
    once: true,
  });
  seen?.(handle);
  const first = (disposition: "restock" | "discard") =>
    handle.submit(
      acceptIntent(RETURN_ID, {
        expectedVersion: version,
        lines: [{ ...RESTOCK, disposition, itemId: disposition === "restock" ? ITEM_1 : null }],
      }),
    );
  return (
    <>
      <h2 id="owner" tabIndex={-1}>
        Owner
      </h2>
      <OperationShell
        operation="accept-decision"
        handle={handle}
        t={en}
        headingId="owner"
        visible={permitted}
      >
        <button type="button" disabled={!handle.ready} onClick={() => first("restock")}>
          first
        </button>
        <button type="button" disabled={!handle.ready} onClick={() => first("discard")}>
          edited
        </button>
        <button type="button" disabled={!handle.ready} onClick={handle.resendAccept}>
          again
        </button>
      </OperationShell>
      <output>{JSON.stringify(handle.unsettled?.accept ?? null)}</output>
    </>
  );
}

let storage: FakeStorage;
let world: Json;

const inspected = (overrides: Json = {}) =>
  returnListJson({
    items: [
      returnJson({
        status: "inspection_completed",
        items: [returnItemJson()],
        ...overrides,
      }),
    ],
  });

const answer = (overrides: Json = {}): Json => ({
  returnId: RETURN_ID,
  status: "items_accepted",
  version: 4,
  replay: false,
  lines: [
    {
      orderItemRef: LINE_A,
      disposition: "restock",
      requestedQuantity: 2,
      appliedQuantity: 2,
      shortfall: 0,
      outcome: "restocked",
      itemId: ITEM_1,
      warehouseId: WAREHOUSE_ID,
    },
  ],
  ...overrides,
});

const answerLine = () => (answer()["lines"] as Json[])[0]!;

type Reply = (path: string, init: unknown, isProof: (body: unknown) => boolean) => Promise<unknown>;
/** A 2xx with this body, judged by the real proof. */
const proven =
  (body: unknown): Reply =>
  async (_path, _init, isProof) =>
    isProof(body) ? { outcome: "ok", data: body } : { outcome: "error", message: "unexpected" };
const refused = (code: string): Reply => {
  return async () => ({ outcome: "conflict", code, message: "server text" });
};
const lost: Reply = async () => ({ outcome: "error", message: "network" });
const held =
  (reply: Deferred<Reply>): Reply =>
  async (...args) =>
    (await reply.take())(...args);

const posts = () =>
  (http.mutate.mock.calls as [string, { body: unknown; idempotencyKey: string }][]).map(
    ([path, init]) => ({ path, body: init.body, key: init.idempotencyKey }),
  );
const records = () => [...storage.data.values()].map((text) => JSON.parse(text) as PendingRecord);
const shown = () => JSON.parse(document.querySelector("output")!.textContent!) as unknown;
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};
const panel = () => screen.queryByRole("region", { name: ops.recoveryTitle });

async function show(props: Parameters<typeof Owner>[0] = {}) {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<Owner {...props} />);
  });
  return view;
}

/** The screen again, once the stored attempt has been read back. */
async function reopen(props: Parameters<typeof Owner>[0] = {}) {
  const view = await show(props);
  await screen.findByRole("region", { name: ops.recoveryTitle });
  return view;
}

/** A first send whose reply was lost, and its component gone. */
async function loseAndUnmount() {
  http.mutate.mockImplementationOnce(lost);
  const view = await show();
  await press(button("first"));
  expect(await screen.findByRole("alert")).toHaveTextContent(guard.unknownResult);
  view.unmount();
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  world = inspected();
  http.get.mockImplementation(async () => ({ outcome: "ok", data: world }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("the accept is stored whole and posted from it", () => {
  it("keeps the version and the canonical choices beside the key", async () => {
    http.mutate.mockImplementationOnce(lost);
    await show();
    await press(button("first"));
    expect(await screen.findByRole("alert")).toHaveTextContent(guard.unknownResult);
    await digestsSettled();
    expect(records()).toMatchObject([{ accept: STORED, starts: 1 }]);
    expect(posts()).toEqual([
      {
        path: `/api/v1/returns/${RETURN_ID}/accept-decision`,
        body: BODY,
        key: records()[0]!.key,
      },
    ]);
    expect(panel()).toBeInTheDocument();
    expect(shown()).toEqual(STORED);
  });

  it.each([
    "items_accepted",
    "refund_requested",
    "replacement_requested",
    "repair_requested",
    "closed",
  ])("sends exactly it again after a remount, with the return since %s", async (status) => {
    await loseAndUnmount();
    world = inspected({ status, version: 7 });
    http.mutate.mockImplementationOnce(proven(answer({ status, version: 7, replay: true })));
    await reopen({ version: 7, offered: () => false });
    expect(shown()).toEqual(STORED);
    await press(button("again"));
    expect(await screen.findByText("accepted here")).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
    expect(records()).toEqual([]);
    expect(panel()).toBeNull();
  });

  it("can send it again when the slot could not be read after the send", async () => {
    http.mutate.mockImplementationOnce(async (...args: Parameters<Reply>) => {
      storage.failing.add("getItem");
      return lost(...args);
    });
    http.mutate.mockImplementationOnce(proven(answer({ replay: true })));
    await show();
    await press(button("first"));
    expect(await screen.findByRole("alert")).toHaveTextContent(guard.unknownResult);
    expect(shown()).toEqual(STORED);
    storage.failing.clear();
    await press(button("again"));
    expect(await screen.findByText("accepted here")).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
  });

  it("never takes the stored attempt up with other choices", async () => {
    await loseAndUnmount();
    await reopen();
    await press(button("edited"));
    expect(await screen.findByRole("alert")).toHaveTextContent(ops.mismatch);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(records()).toMatchObject([{ accept: STORED, starts: 1 }]);
  });
});

describe("an exact resend still needs the role, a current read and the screen", () => {
  it.each([
    ["the role goes", { permitted: false }],
    ["the list can no longer be read", { fresh: false }],
  ])("sends nothing when %s after the press", async (_n, change) => {
    await loseAndUnmount();
    const view = await reopen();
    const digest = holdDigest();
    fireEvent.click(button("again"));
    await digest.held;
    view.rerender(<Owner {...change} />);
    await act(() => digest.release());
    expect(await screen.findByRole("alert")).toHaveTextContent(ops.factsChanged);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(records()).toHaveLength(1);
  });

  it("still sends it when the return moves while it is on its way", async () => {
    await loseAndUnmount();
    http.mutate.mockImplementationOnce(proven(answer({ replay: true })));
    const view = await reopen();
    const digest = holdDigest();
    fireEvent.click(button("again"));
    await digest.held;
    world = inspected({ status: "closed", version: 8 });
    view.rerender(<Owner version={8} />);
    await act(() => digest.release());
    expect(await screen.findByText("accepted here")).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
  });

  it("sends nothing when the screen is gone before the post", async () => {
    await loseAndUnmount();
    const view = await reopen();
    const digest = holdDigest();
    fireEvent.click(button("again"));
    await digest.held;
    view.unmount();
    await act(() => digest.release());
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(records()).toHaveLength(1);
  });

  it("offers nothing without the role", async () => {
    await loseAndUnmount();
    await reopen({ permitted: false });
    expect(panel()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "again" })).toBeNull();
  });
});

describe("a first send keeps every check", () => {
  it("sends nothing when the version moved while it was on its way", async () => {
    const view = await show();
    const digest = holdDigest();
    fireEvent.click(button("first"));
    await digest.held;
    view.rerender(<Owner version={4} />);
    await act(() => digest.release());
    expect(await screen.findByRole("alert")).toHaveTextContent(ops.factsChanged);
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(records()).toEqual([]);
  });

  it.each([
    ["before the slot is taken", [false], 1],
    ["again before the post", [true, false], 2],
  ])("asks the offer %s", async (_n, answers, asked) => {
    const offered = vi.fn(() => answers.shift() ?? false);
    await show({ offered });
    await press(button("first"));
    expect(await screen.findByRole("alert")).toHaveTextContent(ops.factsChanged);
    expect(offered).toHaveBeenCalledTimes(asked);
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(records()).toEqual([]);
  });
});

describe("a stored accept is believed only as it was fingerprinted", () => {
  type Stored = { accept?: { expectedVersion: number; lines: Json[] }; fingerprint: string };
  it.each<[string, (record: Stored) => void]>([
    ["another disposition", (r) => (r.accept!.lines[0]!["disposition"] = "discard")],
    ["another location", (r) => (r.accept!.lines[0]!["itemId"] = ITEM_2)],
    ["another version", (r) => (r.accept!.expectedVersion = 4)],
    ["another fingerprint", (r) => (r.fingerprint = "0".repeat(64))],
    ["no choices", (r) => delete r.accept],
  ])("%s reads as unreadable and sends nothing", async (_n, edit) => {
    await loseAndUnmount();
    const [slot, text] = [...storage.data][0]!;
    const record = JSON.parse(text) as Stored;
    edit(record);
    storage.data.set(slot, JSON.stringify(record));
    await reopen();
    expect(screen.getByRole("region", { name: ops.recoveryTitle })).toHaveTextContent(
      ops.recoveryUnreadable.replace("{what}", ops.what["accept-decision"]),
    );
    expect(shown()).toBeNull();
    await press(button("again"));
    await press(button("first"));
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(storage.data.get(slot)).toBe(JSON.stringify(record));
  });

  it("sends nothing on a first send where the browser cannot fingerprint", async () => {
    vi.spyOn(globalThis.crypto.subtle, "digest").mockRejectedValue(new Error("no digest"));
    await show();
    await press(button("first"));
    expect(await screen.findByRole("alert")).toHaveTextContent(ops.storage);
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });

  it("does not believe a stored one where the browser cannot fingerprint", async () => {
    await loseAndUnmount();
    vi.spyOn(globalThis.crypto.subtle, "digest").mockRejectedValue(new Error("no digest"));
    await reopen();
    expect(panel()).toBeInTheDocument();
    expect(shown()).toBeNull();
    await press(button("again"));
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(storage.data.size).toBe(1);
  });

  it("is read only from an accept's own slot: another operation still drifts", () => {
    const record = {
      v: 1,
      scope: { operation: "inspection" },
      key: "key-1",
      fingerprint: "f",
      starts: 1,
      expectedVersion: 3,
      accept: STORED,
    } as unknown as PendingRecord;
    const read = unsettledOf({ status: "found", record });
    expect(read?.accept).toBeNull();
    expect(driftOf(read, 4)).toBe("changed");
  });
});

describe("two starts of one accept, settled in either order", () => {
  /** The first send is out, its component is gone, and the stored accept is sent a second time. */
  async function twice() {
    const original = deferred<Reply>();
    const resent = deferred<Reply>();
    http.mutate.mockImplementationOnce(held(original)).mockImplementationOnce(held(resent));
    const view = await show();
    fireEvent.click(button("first"));
    await act(() => original.taken);
    view.unmount();
    await reopen();
    fireEvent.click(button("again"));
    await act(() => resent.taken);
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
    /** Gives one of the two its answer; each test waits for what that answer leaves behind. */
    const settle = (which: Deferred<Reply>, reply: Reply) => act(async () => which.resolve(reply));
    return { original, resent, settle };
  }

  it("the original first: the replay is proven and nothing stays", async () => {
    const { original, resent, settle } = await twice();
    await settle(original, proven(answer()));
    await waitFor(() => expect(records()).toEqual([]));
    await settle(resent, proven(answer({ replay: true })));
    expect(await screen.findByText("accepted here")).toBeInTheDocument();
    await digestsSettled();
    expect(records()).toEqual([]);
    expect(panel()).toBeNull();
    expect(posts()).toHaveLength(2);
  });

  it("the resend refused first: the key stays until the original is proven", async () => {
    const { original, resent, settle } = await twice();
    await settle(resent, refused("CONCURRENCY"));
    expect(await screen.findByRole("alert")).toHaveTextContent(guard.attemptUnconfirmed);
    await digestsSettled();
    expect(records()).toMatchObject([{ accept: STORED, starts: 2 }]);
    await settle(original, proven(answer()));
    await waitFor(() => expect(records()).toEqual([]));
    await press(button(ops.checkAgain));
    expect(panel()).toBeNull();
    await digestsSettled();
    expect(posts()).toHaveLength(2);
  });
});

describe("an answer that proves nothing keeps the key", () => {
  it.each<[string, unknown]>([
    ["another return", answer({ returnId: OTHER_RETURN_ID })],
    ["no line", answer({ lines: [] })],
    ["another disposition", answer({ lines: [{ ...answerLine(), disposition: "discard" }] })],
    ["no body", null],
  ])("a 2xx naming %s", async (_n, body) => {
    http.mutate.mockImplementationOnce(proven(body));
    http.mutate.mockImplementationOnce(proven(answer({ replay: true })));
    await show();
    await press(button("first"));
    expect(await screen.findByRole("alert")).toHaveTextContent(guard.unknownResult);
    await digestsSettled();
    expect(records()).toMatchObject([{ accept: STORED }]);
    await press(button("again"));
    expect(await screen.findByText("accepted here")).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
  });
});

describe("a final conflict whose record stays", () => {
  it("holds, survives Dismiss, and is cleared by a local Check with no second post", async () => {
    http.mutate.mockImplementationOnce(async (...args: Parameters<Reply>) => {
      storage.failing.add("removeItem");
      return refused("RETURN_DECISION_CONFLICT")(...args);
    });
    await show();
    await press(button("first"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      guard.codes.RETURN_DECISION_CONFLICT,
    );
    const settled = () => screen.getByRole("region", { name: ops.settledTitle });
    expect(settled()).toBeInTheDocument();
    expect(panel()).toBeNull();
    await press(button(ops.dismiss));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("first").disabled).toBe(true);
    expect(button("again").disabled).toBe(true);
    storage.failing.clear();
    await press(within(settled()).getByRole("button", { name: ops.checkAgain }));
    expect(screen.queryByRole("region", { name: ops.settledTitle })).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    expect(button("first").disabled).toBe(true);
    expect(button("again").disabled).toBe(true);
    expect(posts()).toHaveLength(1);
  });

  it("refuses a press made after the lock is given back and before the screen redraws", async () => {
    http.mutate.mockImplementation(proven(answer()));
    let latest: ReturnType<typeof useReturnOperation> | undefined;
    const next = acceptIntent(RETURN_ID, STORED);
    const fingerprint = vi.fn(next.fingerprint);
    let pressed = false;
    // two turns after the answer's last step: the lock is free and nothing has been redrawn
    nav.refresh.mockImplementation(() =>
      queueMicrotask(() =>
        queueMicrotask(() => {
          pressed = true;
          latest!.submit({ ...next, fingerprint });
        }),
      ),
    );
    await show({ seen: (handle) => (latest = handle) });
    await press(button("first"));
    expect(await screen.findByText("accepted here")).toBeInTheDocument();
    expect(pressed).toBe(true);
    expect(fingerprint).not.toHaveBeenCalled();
  });
});
