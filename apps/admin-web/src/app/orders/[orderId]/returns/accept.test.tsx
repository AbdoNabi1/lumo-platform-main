import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  deferred,
  holdDigest,
  holdNextRead,
  installStorage,
  onlyRecord,
  ORDER,
  returnableLine,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import {
  ITEM_1,
  ITEM_2,
  LINE_A,
  LINE_B,
  ORDER_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
  WAREHOUSE_ID,
} from "@/lib/returns/test-fixtures";
import type * as Pending from "@/lib/returns/pending-operation";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

/*
 * T4b-2 checkpoint 2 — the accept screen on the real returns page with its real owner and server action; only the API,
 * the session and the framework are faked.
 */
const api = vi.hoisted(() => ({
  fetchReturnByOrder: vi.fn(),
  fetchReturnsByOrder: vi.fn(),
  submitAcceptDecision: vi.fn(),
  submitClose: vi.fn(),
  submitCreateReturn: vi.fn(),
  submitDecision: vi.fn(),
  submitInspection: vi.fn(),
  submitMarkReceived: vi.fn(),
  submitRejectItems: vi.fn(),
  submitResolution: vi.fn(),
  submitRma: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  readSession: vi.fn(),
  refresh: vi.fn(),
  locale: "en",
}));

vi.mock("@/lib/returns/pending-operation", async (original) => {
  const real = await original<typeof Pending>();
  const { gatedRead } = await import("@/components/orders/returns/test-harness");
  return {
    ...real,
    readPending: (...args: Parameters<typeof real.readPending>) =>
      gatedRead(args[1].operation, real.readPending(...args)),
  };
});
vi.mock("@/lib/api/returns", () => api);
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    ["admin", "operator", "viewer"].find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: mocks.locale }) }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: Page } = await import("./page");

const copy = en.returnAccept;
const ops = en.returnOps;
const acceptLabel = en.returnLifecycle.acceptItems;
const WAREHOUSE_2 = "00000000-0000-4000-8000-000000000010";
const PLATE_ITEM = "00000000-0000-4000-8000-000000000011";

type Json = Record<string, unknown>;
let storage: FakeStorage;
/** What the server holds now. */
let world: Json;

const full = (passed = true) => ({
  state: "full",
  passed,
  note: null,
  confirmedQuantity: 2,
  actorId: "staff-2",
  at: "2026-12-02T10:00:00.000Z",
});
const receipt = (kind = "manual") => ({
  kind,
  actorId: "staff-2",
  receivedAt: "2026-12-02T09:00:00.000Z",
  note: null,
});

const stockRow = (itemId = ITEM_1, warehouseName: string | null = "Main", remaining = 5) => ({
  itemId,
  warehouseId: itemId === ITEM_2 ? WAREHOUSE_2 : WAREHOUSE_ID,
  warehouseName,
  remaining,
});

const previewLine = (overrides: Json = {}) => ({
  orderItemRef: LINE_A,
  requestedQuantity: 2,
  candidates: [stockRow()],
  poolState: "eligible",
  shipmentPending: false,
  manualReturnRestock: { state: "known", quantity: 0, scope: "variant_since_first_shipment" },
  ...overrides,
});

interface Setup {
  readonly items?: Json[];
  readonly preview?: Json;
  readonly receipt?: Json | null;
  readonly more?: Json;
}

function inspected({ items, preview, receipt: given = receipt(), more = {} }: Setup = {}): Json {
  const lines = items ?? [returnItemJson({ inspection: full() })];
  return returnListJson({
    items: [
      returnJson({
        status: "inspection_completed",
        items: lines,
        receipt: given,
        receiptEvidence: given === null ? "missing" : "recorded",
        approved: true,
        acceptPreview: preview ?? { lines: [previewLine()] },
        ...more,
      }),
    ],
    returnable: [returnableLine(LINE_A, 0), returnableLine(LINE_B, 0, 1)],
  });
}

const two = () => [
  returnItemJson({ inspection: full() }),
  returnItemJson({ orderItemRef: LINE_B, productRef: "product-b", inspection: full() }),
];
const withRows = (...candidates: Json[]) => ({ lines: [previewLine({ candidates })] });

/** The server after the accept: what it did per line, and who decided. */
function accepted(actorId = "staff-2", status = "items_accepted"): Json {
  return returnListJson({
    items: [
      returnJson({
        status,
        version: 4,
        receipt: receipt(),
        receiptEvidence: "recorded",
        items: [
          returnItemJson({
            inspection: full(),
            disposition: "restock",
            outcome: {
              requestedQuantity: 2,
              appliedQuantity: 1,
              shortfall: 1,
              outcome: "capped",
              itemId: ITEM_1,
              warehouseId: WAREHOUSE_ID,
            },
          }),
        ],
        acceptDecision: { actorId, decidedAt: "2026-12-03T10:00:00.000Z" },
      }),
    ],
  });
}

const okAnswer = {
  outcome: "ok",
  data: {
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
  },
};

const page = () => Page({ params: Promise.resolve({ orderId: ORDER_ID }) });

async function show() {
  const ui = await page();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(ui);
  });
  return view;
}
/** What `router.refresh()` does: the page is read again into the same mounted tree. */
async function reread(view: ReturnType<typeof render>) {
  const ui = await page();
  await act(async () => {
    view.rerender(ui);
  });
}

const press = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
/** The accept row of a line: the create form has a group of the same name. */
const line = (name = "Mug", t: Dictionary = en) =>
  within(
    screen
      .getAllByRole("group", { name: new RegExp(`^${name}`) })
      .find((group) => within(group).queryByLabelText(t.returnAccept.dispositionLabel) !== null)!,
  );
const select = (name = "Mug") =>
  line(name).getByLabelText(copy.dispositionLabel) as HTMLSelectElement;
const location = (name = "Mug") =>
  line(name).queryByLabelText(copy.locationLabel) as HTMLSelectElement | null;
const choose = (element: HTMLElement, value: string) =>
  act(async () => {
    fireEvent.change(element, { target: { value } });
  });
const options = (element: HTMLSelectElement) => [...element.options].map((option) => option.value);
const dialog = () => screen.queryByRole("dialog");
const confirm = (name: string = acceptLabel) => within(dialog()!).getByRole("button", { name });
/** A send waits for its digest, so it has left and been answered only once the screen says what with. */
const answered = async (said: string = en.returnGuard.unknownResult) =>
  expect((await screen.findAllByText(said, { exact: false })).length).toBeGreaterThan(0);
const posts = () =>
  api.submitAcceptDecision.mock.calls as [
    string,
    { lines: Json[]; expectedVersion: number },
    string,
  ][];

async function restockAndOpen() {
  await choose(select(), "restock");
  await press(button(acceptLabel));
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  mocks.locale = "en";
  storage = installStorage();
  world = inspected();
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: world }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["operator"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
  api.submitAcceptDecision.mockResolvedValue({ outcome: "unknown" });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("missing evidence", () => {
  it.each<[string, Json | null, string]>([
    ["not inspected", null, copy.needInspection],
    ["inspected the old way", { ...full(), state: "legacy" }, copy.needInspectionAgain],
  ])("a line %s: no accept, and what to record is named and linked", async (_n, given, said) => {
    world = inspected({
      items: [
        returnItemJson({ inspection: full() }),
        returnItemJson({ orderItemRef: LINE_B, productRef: "product-b", inspection: given }),
      ],
      preview: { unavailable: true },
    });
    await show();
    expect(screen.queryByRole("button", { name: acceptLabel })).toBeNull();
    const need = screen.getByRole("list", { name: copy.needed });
    expect(within(need).getAllByRole("listitem")).toHaveLength(1);
    expect(need).toHaveTextContent(said.replace("{item}", "Plate × 2"));
    const link = within(need).getByRole("link", { name: copy.goToInspection });
    const target = document.getElementById(link.getAttribute("href")!.slice(1));
    expect(target).toHaveAttribute("type", "checkbox");
    expect(screen.getByRole("listitem", { name: /^Plate/ })).toContainElement(target);
  });

  it("a line whose records need a review: no accept and no link", async () => {
    world = inspected({
      items: [returnItemJson({ inspection: { ...full(), state: "review", passed: null } })],
      more: { inspectionReview: true },
    });
    await show();
    expect(screen.queryByRole("button", { name: acceptLabel })).toBeNull();
    const need = screen.getByRole("list", { name: copy.needed });
    expect(need).toHaveTextContent(copy.needInspectionReview.replace("{item}", "Mug × 2"));
    expect(within(need).queryByRole("link")).toBeNull();
  });

  it.each([
    ["no receipt", null, copy.blockedReceipt, copy.needReceipt],
    ["an old-way receipt", receipt("legacy_staff_receipt"), copy.receiptAgain, copy.receiptAgain],
  ])(
    "with %s only restock is missing, and the receipt control is linked",
    async (_n, given, onLine, below) => {
      world = inspected({ receipt: given });
      await show();
      expect(options(select())).toEqual(["", "discard", "refurbish", "return_to_vendor"]);
      expect(line().getByText(onLine)).toBeInTheDocument();
      // said on the line and again under the list, where the link is
      const link0 = screen.getByRole("link", { name: copy.goToReceipt });
      expect(link0.closest("p")).toHaveTextContent(below);
      if (given !== null) {
        expect(document.body).not.toHaveTextContent(copy.needReceipt);
        expect(document.body).not.toHaveTextContent(copy.blockedReceipt);
      }
      const link = screen.getByRole("link", { name: copy.goToReceipt });
      expect(document.getElementById(link.getAttribute("href")!.slice(1))).toBe(
        button(en.returnLifecycle.markReceived),
      );
      await choose(select(), "discard");
      await press(button(acceptLabel));
      await press(confirm());
      await answered();
      await digestsSettled();
      expect(posts()[0]![1].lines).toMatchObject([{ disposition: "discard", itemId: null }]);
    },
  );

  it("links no inspection that is not on screen: one line under review, another not inspected", async () => {
    world = inspected({
      items: [
        returnItemJson({ inspection: { ...full(), state: "review", passed: null } }),
        returnItemJson({ orderItemRef: LINE_B, productRef: "product-b", inspection: null }),
      ],
      more: { inspectionReview: true },
    });
    await show();
    const need = screen.getByRole("list", { name: copy.needed });
    expect(within(need).getAllByRole("listitem")).toHaveLength(2);
    expect(need).toHaveTextContent(copy.needInspection.replace("{item}", "Plate × 2"));
    expect(within(need).queryByRole("link")).toBeNull();
    expect(document.querySelector('input[type="checkbox"][id^="inspection"]')).toBeNull();
  });

  it("shows a viewer no accept and no evidence guidance", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["viewer"], tenantId: "t", principalId: "p" });
    world = inspected({ items: [returnItemJson()], preview: { unavailable: true } });
    await show();
    expect(screen.queryByRole("list", { name: copy.needed })).toBeNull();
    expect(screen.queryByRole("button", { name: acceptLabel })).toBeNull();
  });
});

describe("the choices", () => {
  it("starts on Choose and preselects nothing", async () => {
    await show();
    expect(select().value).toBe("");
    expect(options(select())).toEqual(["", "restock", "discard", "refurbish", "return_to_vendor"]);
    expect(location()).toBeNull();
  });

  it("offers no restock on a line that failed inspection, and says why", async () => {
    world = inspected({ items: [returnItemJson({ inspection: full(false) })] });
    await show();
    expect(options(select())).toEqual(["", "discard", "refurbish", "return_to_vendor"]);
    expect(line().getByText(copy.blockedFailed)).toBeInTheDocument();
  });

  it.each<[string, Json, string]>([
    ["unavailable", { unavailable: true }, copy.blockedUnavailable],
    [
      "pending",
      {
        lines: [previewLine({ candidates: [], poolState: "pending", shipmentPending: true })],
      },
      copy.blockedPending,
    ],
    ["under review", { lines: [previewLine({ poolState: "review" })] }, copy.blockedReview],
  ])("offers no restock while stock is %s, keeping the other choices", async (_n, preview, why) => {
    world = inspected({ preview });
    await show();
    expect(options(select())).toEqual(["", "discard", "refurbish", "return_to_vendor"]);
    expect(line().getByText(why)).toBeInTheDocument();
    await choose(select(), "refurbish");
    await press(button(acceptLabel));
    await press(confirm());
    await answered();
    await digestsSettled();
    expect(posts()[0]![1].lines).toMatchObject([{ disposition: "refurbish", itemId: null }]);
  });

  it("says those three differently from each other and from nothing left", () => {
    const said = [
      copy.blockedUnavailable,
      copy.blockedPending,
      copy.blockedReview,
      copy.estimateNoneLeft,
    ];
    expect(new Set(said).size).toBe(4);
  });

  it.each([
    ["exhausted", copy.estimateNoneLeft.replace("{requested}", "2")],
    ["absent", copy.estimateNoRecord],
  ])("offers restock of an %s pool and says it adds nothing", async (poolState, said) => {
    world = inspected({ preview: { lines: [previewLine({ candidates: [], poolState })] } });
    await show();
    await choose(select(), "restock");
    expect(line().getByText(said)).toBeInTheDocument();
    await press(button(acceptLabel));
    await press(confirm());
    await answered();
    await digestsSettled();
    expect(posts()[0]![1].lines).toMatchObject([{ disposition: "restock", itemId: null }]);
  });

  it("asks for every missing choice, marks each and posts nothing", async () => {
    world = inspected({
      items: two(),
      preview: {
        lines: [
          previewLine(),
          previewLine({ orderItemRef: LINE_B, candidates: [stockRow(PLATE_ITEM)] }),
        ],
      },
    });
    await show();
    await press(button(acceptLabel));
    expect(screen.getByRole("alert")).toHaveTextContent(copy.errorBanner);
    for (const name of ["Mug", "Plate"]) {
      expect(select(name)).toHaveAttribute("aria-invalid", "true");
      expect(select(name)).toHaveAccessibleDescription(copy.errorChoice);
    }
    expect(document.activeElement).toBe(select("Mug"));
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toEqual([]);
  });
});

describe("the location", () => {
  it("shows the only row and submits exactly it", async () => {
    await show();
    await choose(select(), "restock");
    expect(location()).toBeNull();
    expect(line().getByText(/Goes back to/)).toHaveTextContent(
      copy.locationOnly.replace("{name}", "Main").replace("{count}", "5"),
    );
    await press(button(acceptLabel));
    await press(confirm());
    await answered();
    await digestsSettled();
    expect(posts()[0]![1]).toEqual({
      expectedVersion: 3,
      lines: [{ orderItemRef: LINE_A, disposition: "restock", itemId: ITEM_1, quantity: 2 }],
    });
  });

  it("needs a choice between two rows and submits the chosen one", async () => {
    world = inspected({ preview: withRows(stockRow(), stockRow(ITEM_2, "Alex", 1)) });
    await show();
    await choose(select(), "restock");
    expect(location()!.value).toBe("");
    await press(button(acceptLabel));
    expect(location()).toHaveAttribute("aria-invalid", "true");
    expect(location()).toHaveAccessibleDescription(copy.errorLocation);
    expect(document.activeElement).toBe(location());
    expect(dialog()).toBeNull();
    await choose(location()!, ITEM_2);
    await press(button(acceptLabel));
    await press(confirm());
    await answered();
    await digestsSettled();
    expect(posts()[0]![1].lines).toMatchObject([{ itemId: ITEM_2 }]);
  });

  it.each([
    ["one other row", withRows(stockRow(ITEM_2, "Alex"))],
    ["no row", { lines: [previewLine({ candidates: [], poolState: "exhausted" })] }],
  ])("asks again when the chosen row is gone, leaving %s", async (_n, preview) => {
    const view = await show();
    await choose(select(), "restock");
    world = inspected({ preview });
    await reread(view);
    expect(select().value).toBe("");
    expect(line().getByText(copy.locationGone)).toBeInTheDocument();
    await press(button(acceptLabel));
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toEqual([]);
    await choose(select(), "restock");
    expect(line().queryByText(copy.locationGone)).toBeNull();
  });

  it("keeps a chosen row when another appears beside it", async () => {
    const view = await show();
    await choose(select(), "restock");
    world = inspected({ preview: withRows(stockRow(ITEM_2, "Alex"), stockRow()) });
    await reread(view);
    expect(location()!.value).toBe(ITEM_1);
  });

  it.each([
    ["with a row", undefined],
    ["with no row", { lines: [previewLine({ candidates: [], poolState: "exhausted" })] }],
  ])("forgets a restock %s the moment it stops being offered", async (_n, preview) => {
    world = inspected({ preview });
    const view = await show();
    await choose(select(), "restock");
    world = inspected({ preview: { unavailable: true } });
    await reread(view);
    expect(select().value).toBe("");
    expect(line().queryByText(copy.locationGone)).toBeNull();
    world = inspected({ preview });
    await reread(view);
    expect(select().value).toBe("");
  });

  it.each<[string, Json]>([
    ["the row is replaced", inspected({ preview: withRows(stockRow(ITEM_2, "Alex")) })],
    ["the return moves on", inspected({ more: { status: "closed" } })],
    ["the version moves", inspected({ more: { version: 9 } })],
    ["an inspection is withdrawn", inspected({ items: [returnItemJson()] })],
  ])("closes the unsent confirm for good when %s", async (_n, changed) => {
    const view = await show();
    await restockAndOpen();
    const before = world;
    world = changed;
    await reread(view);
    expect(dialog()).toBeNull();
    world = before;
    await reread(view);
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });

  it("closes the confirm when a row appears where there was none, and never posts it unseen", async () => {
    world = inspected({
      preview: { lines: [previewLine({ candidates: [], poolState: "exhausted" })] },
    });
    const view = await show();
    await restockAndOpen();
    expect(dialog()).not.toBeNull();
    world = inspected({ preview: withRows(stockRow()) });
    await reread(view);
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toEqual([]);
  });

  it("keeps the confirm open, with its estimate, when only the estimate changes", async () => {
    const view = await show();
    await restockAndOpen();
    const said = dialog()!.textContent;
    world = inspected({ preview: withRows(stockRow(ITEM_1, "Main", 1)) });
    await reread(view);
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).not.toBe(said);
    await press(confirm());
    await answered();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("asks the latest preview again before the post", async () => {
    const view = await show();
    await restockAndOpen();
    const digest = holdDigest();
    fireEvent.click(confirm());
    await digest.held;
    world = inspected({ preview: withRows(stockRow(ITEM_2, "Alex")) });
    await reread(view);
    await act(() => digest.release());
    expect(await screen.findAllByText(ops.factsChanged)).not.toHaveLength(0);
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });
});

describe("the estimate and the advisory", () => {
  const shared = () =>
    inspected({
      items: two(),
      preview: {
        lines: [
          previewLine({ candidates: [stockRow(ITEM_1, "Main", 3)] }),
          previewLine({ orderItemRef: LINE_B, candidates: [stockRow(ITEM_1, "Main", 3)] }),
        ],
      },
    });
  const short = (applied: number) =>
    copy.estimateShort
      .replace("{applied}", String(applied))
      .replace("{requested}", "2")
      .replace("{shortfall}", String(2 - applied));
  const whole = copy.estimate.replace("{applied}", "2").replace("{requested}", "2");

  it("follows each edit: one balance per row, spent in line order", async () => {
    world = shared();
    await show();
    await choose(select("Plate"), "restock");
    expect(line("Plate").getByText(whole)).toBeInTheDocument();
    await choose(select("Mug"), "restock");
    expect(line("Mug").getByText(whole)).toBeInTheDocument();
    expect(line("Plate").getByText(short(1))).toBeInTheDocument();
    await choose(select("Mug"), "discard");
    expect(line("Mug").getByText(copy.estimateNoStock)).toBeInTheDocument();
    expect(line("Plate").getByText(whole)).toBeInTheDocument();
  });

  it("follows a fresh preview", async () => {
    const view = await show();
    await choose(select(), "restock");
    world = inspected({ preview: withRows(stockRow(ITEM_1, "Main", 1)) });
    await reread(view);
    expect(line().getByText(short(1))).toBeInTheDocument();
  });

  it.each<[string, Json, string]>([
    [
      "units added by hand",
      { state: "known", quantity: 3, scope: "variant_since_first_shipment" },
      copy.manualAdded.replace("{count}", "3"),
    ],
    ["an unreadable count", { state: "unavailable" }, copy.manualUnknown],
  ])("warns of %s on the line and in the confirm", async (_n, manualReturnRestock, said) => {
    world = inspected({ preview: { lines: [previewLine({ manualReturnRestock })] } });
    await show();
    expect(screen.queryByText(said)).toBeNull();
    await restockAndOpen();
    expect(within(dialog()!).getByText(said)).toBeInTheDocument();
    await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    expect(line().getByText(said)).toBeInTheDocument();
  });

  it("says nothing of hand-added units when there are none", async () => {
    await show();
    await choose(select(), "restock");
    expect(screen.queryByText(copy.manualUnknown)).toBeNull();
    expect(screen.queryByText(/added back by hand/)).toBeNull();
  });
});

describe("the confirm", () => {
  it("lists what will be sent, starts on Cancel, and sends nothing until confirmed", async () => {
    await show();
    await restockAndOpen();
    const chosen = within(dialog()!).getByRole("list", { name: copy.chosen });
    expect(chosen).toHaveTextContent(`Mug × 2 — ${copy.restock} · Main`);
    expect(dialog()).toHaveAccessibleDescription(copy.confirmWarning);
    expect(document.activeElement).toBe(
      within(dialog()!).getByRole("button", { name: ops.cancel }),
    );
    await digestsSettled();
    expect(posts()).toEqual([]);
    await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toEqual([]);
    // the dialog returns focus once it has left
    await waitFor(() => expect(document.activeElement).toBe(button(acceptLabel)));
  });

  it("keeps the choices after a refusal and sends the edited ones next", async () => {
    world = inspected({ preview: withRows(stockRow(), stockRow(ITEM_2, "Alex")) });
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "conflict",
      code: "RESTOCK_LOCATION_REQUIRED",
      message: "server text",
    });
    await show();
    await choose(select(), "restock");
    await choose(location()!, ITEM_1);
    await press(button(acceptLabel));
    await press(confirm());
    expect(await within(dialog()!).findByRole("alert")).toHaveTextContent(
      en.returnGuard.codes.RESTOCK_LOCATION_REQUIRED,
    );
    await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    expect(select().value).toBe("restock");
    expect(location()!.value).toBe(ITEM_1);
    await choose(location()!, ITEM_2);
    await press(button(acceptLabel));
    await press(confirm());
    await answered(en.returnGuard.codes.RESTOCK_LOCATION_REQUIRED);
    await digestsSettled();
    expect(posts()[1]![1].lines).toMatchObject([{ itemId: ITEM_2 }]);
  });
});

describe("what the server did", () => {
  const capped = copy.capped
    .replace("{applied}", "1")
    .replace("{requested}", "2")
    .replace("{shortfall}", "1");
  const restocked = copy.restocked.replace("{applied}", "2").replace("{requested}", "2");
  const result = () => screen.getByRole("region", { name: copy.resultTitle });

  it("is shown from the answer while the list has not caught up", async () => {
    api.submitAcceptDecision.mockResolvedValue(okAnswer);
    await show();
    await restockAndOpen();
    await press(confirm());
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    expect(result()).toHaveTextContent(restocked);
    expect(result()).toHaveTextContent("Main");
    expect(dialog()).toBeNull();
  });

  it("is then shown from the list, with who and when, and focus on the heading", async () => {
    api.submitAcceptDecision.mockImplementation(async () => {
      world = accepted("staff-1");
      return okAnswer;
    });
    const view = await show();
    await restockAndOpen();
    await press(confirm());
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    await reread(view);
    expect(result()).toHaveTextContent(capped);
    expect(result()).not.toHaveTextContent(restocked);
    expect(result()).toHaveTextContent(/Accepted by you on .*2026/);
    expect(result()).toHaveTextContent("Main");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: /^Return 1/ }));
  });

  it("after a reload has no location name, and never an id", async () => {
    world = accepted("staff-2", "closed");
    await show();
    expect(result()).toHaveTextContent(capped);
    expect(result()).toHaveTextContent(/Accepted by a staff member on/);
    expect(result()).not.toHaveTextContent("Main");
    for (const id of [ITEM_1, WAREHOUSE_ID, "staff-2"]) {
      expect(document.body.innerHTML).not.toContain(id);
    }
  });

  it("says an old accept's stock effect was not recorded", async () => {
    world = returnListJson({
      items: [
        returnJson({
          status: "items_accepted",
          items: [returnItemJson({ disposition: "discard" })],
        }),
      ],
    });
    await show();
    expect(result()).toHaveTextContent(copy.discard);
    expect(result()).toHaveTextContent(copy.effectUnknown);
  });
});

describe("a lost accept", () => {
  async function lose() {
    const view = await show();
    await restockAndOpen();
    await press(confirm());
    expect(await within(dialog()!).findByRole("alert")).toHaveTextContent(
      en.returnGuard.unknownResult,
    );
    await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    return view;
  }
  const panel = () => screen.getByRole("region", { name: ops.recoveryTitle });
  const resend = () => within(panel()).getByRole("button", { name: ops.sendAgain });

  it("shows what was chosen, hides the form and resends only behind the confirm", async () => {
    await lose();
    expect(within(panel()).getByRole("list", { name: copy.chosen })).toHaveTextContent(
      `Mug × 2 — ${copy.restock} · Main`,
    );
    expect(screen.queryByLabelText(copy.dispositionLabel)).toBeNull();
    await press(resend());
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(dialog()).toHaveAccessibleDescription(copy.resendWarning);
    expect(document.activeElement).toBe(
      within(dialog()!).getByRole("button", { name: ops.cancel }),
    );
    api.submitAcceptDecision.mockResolvedValue(okAnswer);
    await press(confirm(ops.sendAgain));
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toEqual(posts()[0]);
    expect(dialog()).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it("is sent as stored after the return has closed, naming no location it cannot", async () => {
    const view = await lose();
    view.unmount();
    world = accepted("staff-2", "closed");
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "ok",
      data: { ...okAnswer.data, status: "closed", replay: true },
    });
    await show();
    await screen.findByRole("region", { name: ops.recoveryTitle });
    expect(panel()).toHaveTextContent(`Mug × 2 — ${copy.restock} · ${copy.locationThen}`);
    await press(resend());
    await press(confirm(ops.sendAgain));
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
  });

  it("is not offered for sending without the role", async () => {
    const view = await lose();
    view.unmount();
    mocks.readSession.mockResolvedValue({
      roles: ["viewer"],
      tenantId: "tenant-1",
      principalId: "staff-1",
    });
    await show();
    await screen.findByRole("region", { name: ops.recoveryTitle });
    expect(panel()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ops.sendAgain })).toBeNull();
  });

  it("can be given up, and the form comes back", async () => {
    await lose();
    const key = onlyRecord(storage).key;
    await press(within(panel()).getByRole("button", { name: ops.startOver }));
    const asked = await screen.findByRole("dialog", { name: ops.startOverTitle });
    await press(within(asked).getByRole("button", { name: ops.startOver }));
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    await press(button(acceptLabel));
    await press(confirm());
    await answered();
    expect(posts()[1]![2]).not.toBe(key);
  });

  it("closes its confirm while the request is out and sends it once", async () => {
    await lose();
    const answer = deferred<unknown>();
    api.submitAcceptDecision.mockImplementation(() => answer.take());
    await press(resend());
    fireEvent.click(confirm(ops.sendAgain));
    await act(() => answer.taken);
    await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    expect(dialog()).toBeNull();
    await act(async () => answer.resolve(okAnswer));
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toHaveLength(2);
  });
});

describe("what the server will refuse is not offered", () => {
  const listWith = (setup: Setup, ...returnable: Json[]) => ({ ...inspected(setup), returnable });
  const blockedA = () => returnableLine(LINE_A, 0, 2, true);
  const free = () => returnableLine(LINE_A, 0);
  const bothLines: Setup = {
    items: two(),
    preview: {
      lines: [previewLine(), previewLine({ orderItemRef: LINE_B, candidates: [stockRow()] })],
    },
  };
  const unreadable = { returnId: "00000000-0000-4000-8000-000000000099", orderRef: ORDER_ID };
  const offersRestock = (name = "Mug") => options(select(name)).includes("restock");

  it.each<[string, () => Json, readonly string[]]>([
    ["its line is blocked", () => listWith({}, blockedA()), ["Mug"]],
    [
      "another of its lines is blocked",
      () => listWith(bothLines, free(), returnableLine(LINE_B, 0, 1, true)),
      ["Mug", "Plate"],
    ],
    [
      "a return of the order cannot be read",
      () => ({ ...listWith(bothLines, free()), unreadable: [unreadable] }),
      ["Mug", "Plate"],
    ],
  ])("withholds restock on every line when %s", async (_n, given, names) => {
    world = given();
    await show();
    for (const name of names) {
      expect(offersRestock(name)).toBe(false);
      expect(line(name).getByText(copy.blockedCapacity)).toBeInTheDocument();
      expect(options(select(name))).toContain("discard");
      await choose(select(name), "discard");
    }
    await press(button(acceptLabel));
    await press(confirm());
    await answered();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("keeps restock when the block is on a line outside this return", async () => {
    world = listWith({}, free(), returnableLine(LINE_B, 0, 1, true));
    await show();
    expect(offersRestock()).toBe(true);
    expect(screen.queryByText(copy.blockedCapacity)).toBeNull();
  });

  it("closes an unsent confirm, and forgets the restock, when the line is blocked under it", async () => {
    const view = await show();
    await restockAndOpen();
    world = listWith({}, blockedA());
    await reread(view);
    expect(dialog()).toBeNull();
    expect(select().value).toBe("");
    await digestsSettled();
    expect(posts()).toEqual([]);
  });

  it("sends nothing when the line is blocked while the accept is on its way", async () => {
    const view = await show();
    await restockAndOpen();
    const digest = holdDigest();
    fireEvent.click(confirm());
    await act(() => digest.held);
    world = listWith({}, blockedA());
    await reread(view);
    await digest.release();
    expect(await within(dialog()!).findByRole("alert")).toHaveTextContent(ops.factsChanged);
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });

  const variantOrder = (variantRef: string) => ({
    ...ORDER,
    items: ORDER.items.map((item) => ({ ...item, variantRef })),
  });
  const rejection = { actorId: "staff-2", decidedAt: "2026-12-02T11:00:00.000Z", note: null };
  const oneLine = (overrides: Json) => [returnItemJson({ inspection: full(), ...overrides })];

  it.each<[string, Setup, object?]>([
    ["it was not approved", { more: { approved: false } }],
    ["a rejection is recorded", { more: { rejection } }],
    ["a line is not on the order", { items: oneLine({ orderItemRef: PLATE_ITEM }) }],
    ["a line names another product", { items: oneLine({ productRef: "product-x" }) }],
    [
      "a line names another variant",
      { items: oneLine({ variantRef: "variant-1" }) },
      variantOrder("variant-2"),
    ],
  ])("withholds the whole accept when %s", async (_n, setup, order) => {
    world = inspected(setup);
    if (order) mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order });
    await show();
    expect(screen.getByText(copy.withheld)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: acceptLabel })).toBeNull();
    expect(screen.queryByRole("list", { name: copy.needed })).toBeNull();
  });

  it.each<[string, Json, object]>([
    ["the order read carries no variant", { variantRef: "variant-1" }, ORDER],
    ["the return line carries none", { variantRef: null }, variantOrder("variant-2")],
    ["both name the same one", { variantRef: "variant-1" }, variantOrder("variant-1")],
  ])("offers it when %s", async (_n, overrides, order) => {
    world = inspected({ items: oneLine(overrides) });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order });
    await show();
    expect(button(acceptLabel)).toBeInTheDocument();
    expect(screen.queryByText(copy.withheld)).toBeNull();
  });

  it("closes an unsent confirm when a rejection appears under it", async () => {
    const view = await show();
    await restockAndOpen();
    world = inspected({ more: { rejection } });
    await reread(view);
    expect(dialog()).toBeNull();
    expect(screen.getByText(copy.withheld)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()).toEqual([]);
  });

  it("still sends a stored accept again, whatever is now withheld", async () => {
    const view = await show();
    await restockAndOpen();
    await press(confirm());
    await answered();
    await press(confirm(ops.cancel));
    world = { ...listWith({ more: { approved: false } }, blockedA()), unreadable: [unreadable] };
    await reread(view);
    await press(button(ops.sendAgain));
    api.submitAcceptDecision.mockResolvedValue(okAnswer);
    await press(confirm(ops.sendAgain));
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
  });
});

describe("a final answer finishes the accept", () => {
  const conflict = {
    outcome: "conflict",
    code: "RETURN_DECISION_CONFLICT",
    message: "server text",
  };
  async function pressEveryWay() {
    await choose(select(), "restock");
    expect(button(acceptLabel).disabled).toBe(true);
    await press(button(acceptLabel));
    await act(async () => {
      fireEvent.submit(button(acceptLabel).closest("form")!);
    });
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  }

  it.each<[string, unknown, string]>([
    ["a success", okAnswer, copy.done],
    ["a final conflict", conflict, en.returnGuard.codes.RETURN_DECISION_CONFLICT],
  ])("after %s nothing starts from a list that has not caught up", async (_n, reply, said) => {
    api.submitAcceptDecision.mockResolvedValue(reply);
    const view = await show();
    await restockAndOpen();
    await press(confirm());
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(dialog()).toBeNull();
    await press(button(ops.dismiss));
    await reread(view);
    await pressEveryWay();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
  });

  it("stays finished after Check clears a key that was stuck", async () => {
    api.submitAcceptDecision.mockImplementation(async () => {
      storage.failing.add("removeItem");
      return okAnswer;
    });
    const view = await show();
    await restockAndOpen();
    await press(confirm());
    const held = () => screen.queryByRole("region", { name: ops.provenTitle });
    expect(await screen.findByRole("region", { name: ops.provenTitle })).toBeInTheDocument();
    storage.failing.clear();
    await press(within(held()!).getByRole("button", { name: ops.checkAgain }));
    expect(held()).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    await press(button(ops.dismiss));
    await reread(view);
    await pressEveryWay();
  });
});

describe("the reads of a stored accept", () => {
  const panel = () => screen.queryByRole("region", { name: ops.recoveryTitle });
  const inPanel = (name: string) => within(panel()!).getByRole("button", { name });
  async function lose() {
    const view = await show();
    await restockAndOpen();
    await press(confirm());
    await answered();
    await press(confirm(ops.cancel));
    expect(panel()).toBeInTheDocument();
    return view;
  }
  const sendAgain = async () => {
    await press(inPanel(ops.sendAgain));
    await press(confirm(ops.sendAgain));
  };

  it("enables nothing until the stored accept has been read", async () => {
    (await lose()).unmount();
    const release = holdNextRead("accept-decision");
    await show();
    await choose(select(), "discard");
    expect(button(acceptLabel).disabled).toBe(true);
    await press(button(acceptLabel));
    expect(dialog()).toBeNull();
    expect(panel()).toBeNull();
    await release();
    expect(panel()).toBeInTheDocument();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("is not brought back by a Check that answers after it was sent again", async () => {
    await lose();
    const release = holdNextRead("accept-decision");
    await press(inPanel(ops.checkAgain));
    api.submitAcceptDecision.mockResolvedValue(okAnswer);
    await sendAgain();
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    await release();
    expect(panel()).toBeNull();
    expect(screen.getByText(copy.done)).toBeInTheDocument();
  });

  it("is not brought back by a Check that answers after it was given up", async () => {
    await lose();
    const release = holdNextRead("accept-decision");
    await press(inPanel(ops.checkAgain));
    await press(inPanel(ops.startOver));
    const asked = await screen.findByRole("dialog", { name: ops.startOverTitle });
    await press(within(asked).getByRole("button", { name: ops.startOver }));
    expect(panel()).toBeNull();
    await release();
    expect(panel()).toBeNull();
  });

  it("still opens the discard question when Check is pressed while it is opening", async () => {
    await lose();
    const release = holdNextRead("accept-decision");
    await press(inPanel(ops.startOver));
    await press(inPanel(ops.checkAgain));
    await release();
    expect(await screen.findByRole("dialog", { name: ops.startOverTitle })).toBeInTheDocument();
  });

  it("offers no Check while the send is out, and settles it", async () => {
    await lose();
    const answer = deferred<unknown>();
    api.submitAcceptDecision.mockImplementation(() => answer.take());
    await press(inPanel(ops.sendAgain));
    fireEvent.click(confirm(ops.sendAgain));
    await act(() => answer.taken);
    await press(confirm(ops.cancel));
    // no panel while it is out, so no Check can race it
    expect(screen.queryByRole("button", { name: ops.checkAgain })).toBeNull();
    await act(async () => answer.resolve(okAnswer));
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    expect(panel()).toBeNull();
    await digestsSettled();
    expect(posts()).toHaveLength(2);
  });
});

describe("one dialog on the page", () => {
  const portals = () => document.querySelectorAll('[role="dialog"]').length;
  const panel = () => screen.getByRole("region", { name: ops.recoveryTitle });
  const inPanel = (name: string) => within(panel()).getByRole("button", { name });
  async function lose() {
    const view = await show();
    await restockAndOpen();
    await press(confirm());
    await answered();
    await press(confirm(ops.cancel));
    return view;
  }

  it("keeps a stored accept's resend open across a version that moves", async () => {
    const view = await lose();
    await press(inPanel(ops.sendAgain));
    world = accepted("staff-2", "closed");
    await reread(view);
    expect(dialog()).not.toBeNull();
    api.submitAcceptDecision.mockResolvedValue(okAnswer);
    await press(confirm(ops.sendAgain));
    expect(await screen.findByText(copy.done)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual(posts()[0]);
  });

  it("opens no resend while Start over is still checking the stored accept", async () => {
    await lose();
    const resend = inPanel(ops.sendAgain);
    const digest = holdDigest();
    await press(inPanel(ops.startOver));
    await act(() => digest.held);
    await press(resend);
    expect(portals()).toBe(0);
    await digest.release();
    expect(await screen.findByRole("dialog", { name: ops.startOverTitle })).toBeInTheDocument();
    expect(portals()).toBe(1);
  });

  it("opens no Start over while the resend confirm is open", async () => {
    await lose();
    const startOver = inPanel(ops.startOver);
    await press(inPanel(ops.sendAgain));
    await press(startOver);
    expect(portals()).toBe(1);
    expect(dialog()).toHaveAccessibleName(copy.resendTitle);
  });

  it("opens no confirm on another return while one is still opening", async () => {
    const other = "00000000-0000-4000-8000-000000000012";
    const both = inspected();
    const [first] = both["items"] as Json[];
    world = { ...both, items: [first, { ...first, id: other }] };
    await show();
    const card = (of: string) =>
      within(document.querySelector<HTMLElement>(`[data-return="${of}"]`)!);
    await choose(card(RETURN_ID).getByLabelText(copy.dispositionLabel), "restock");
    await press(card(RETURN_ID).getByRole("button", { name: acceptLabel }));
    await press(confirm());
    await answered();
    await press(confirm(ops.cancel));
    await choose(card(other).getByLabelText(copy.dispositionLabel), "restock");
    const digest = holdDigest();
    await press(card(RETURN_ID).getByRole("button", { name: ops.startOver }));
    await act(() => digest.held);
    await press(card(other).getByRole("button", { name: acceptLabel }));
    await digest.release();
    expect(await screen.findByRole("dialog", { name: ops.startOverTitle })).toBeInTheDocument();
    expect(portals()).toBe(1);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });
});

describe("the screen around it", () => {
  it("gives focus to Dismiss when the confirm was cancelled and the form went away", async () => {
    const answer = deferred<unknown>();
    api.submitAcceptDecision.mockImplementation(() => answer.take());
    await show();
    await restockAndOpen();
    fireEvent.click(confirm());
    await act(() => answer.taken);
    await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    await act(async () => answer.resolve({ outcome: "unknown" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(en.returnGuard.unknownResult);
    await waitFor(() => expect(document.activeElement).toBe(button(ops.dismiss)));
  });

  it("leaves focus on Dismiss when the answer lands before the closed confirm gives focus back", async () => {
    const answer = deferred<unknown>();
    api.submitAcceptDecision.mockImplementation(() => answer.take());
    await show();
    await restockAndOpen();
    fireEvent.click(confirm());
    await act(() => answer.taken);
    // the dialog gives focus back from a zero timer after it closed: held here until the answer is on screen
    const real = globalThis.setTimeout;
    const held: (() => void)[] = [];
    const timers = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number) =>
        ms ? real(run, ms) : held.push(run)) as typeof setTimeout);
    await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    timers.mockRestore();
    await act(async () => answer.resolve({ outcome: "unknown" }));
    await waitFor(() => expect(document.activeElement).toBe(button(ops.dismiss)));
    expect(held.length).toBeGreaterThan(0);
    await act(async () => held.forEach((run) => run()));
    expect(document.activeElement).toBe(button(ops.dismiss));
  });

  it("keeps one return's request and result out of the other", async () => {
    const other = "00000000-0000-4000-8000-000000000012";
    const both = inspected();
    const [first] = both["items"] as Json[];
    world = { ...both, items: [first, { ...first, id: other }] };
    const answers = [deferred<unknown>(), deferred<unknown>()];
    let sent = 0;
    api.submitAcceptDecision.mockImplementation(() => answers[sent++]!.take());
    await show();
    const card = (id: string) =>
      within(document.querySelector<HTMLElement>(`[data-return="${id}"]`)!);
    for (const [index, id] of [RETURN_ID, other].entries()) {
      await choose(card(id).getByLabelText(copy.dispositionLabel), "restock");
      await press(card(id).getByRole("button", { name: acceptLabel }));
      fireEvent.click(confirm());
      await act(() => answers[index]!.taken);
      await press(within(dialog()!).getByRole("button", { name: ops.cancel }));
    }
    await act(async () => answers[0]!.resolve(okAnswer));
    expect(await card(RETURN_ID).findByText(copy.done)).toBeInTheDocument();
    expect(card(other).queryByText(copy.done)).toBeNull();
    expect(card(other).queryByRole("region", { name: copy.resultTitle })).toBeNull();
    expect(
      card(other).getByRole("button", { name: en.returnLifecycle.accepting }),
    ).toBeInTheDocument();
    await act(async () => answers[1]!.resolve({ outcome: "unknown" }));
    expect(await screen.findByRole("region", { name: ops.recoveryTitle })).toBeInTheDocument();
    expect(card(RETURN_ID).queryByRole("alert")).toBeNull();
    expect(card(RETURN_ID).getByText(copy.done)).toBeInTheDocument();
  });
});

describe("in Arabic", () => {
  it("says the screen in Arabic with no English words of ours", async () => {
    mocks.locale = "ar";
    world = inspected({
      preview: {
        lines: [
          previewLine({
            candidates: [stockRow(ITEM_1, "الرئيسي")],
            manualReturnRestock: { state: "unavailable" },
          }),
        ],
      },
    });
    await show();
    const group = line("Mug", ar);
    await choose(group.getByLabelText(ar.returnAccept.dispositionLabel), "restock");
    expect(group.getByText(ar.returnAccept.manualUnknown)).toBeInTheDocument();
    const said = Object.values(ar.returnAccept)
      .join(" ")
      .replace(/\{\w+\}/g, "");
    expect(said).not.toMatch(/[A-Za-z]/);
    await press(button(ar.returnLifecycle.acceptItems));
    expect(dialog()).toHaveAccessibleDescription(ar.returnAccept.confirmWarning);
  });
});
