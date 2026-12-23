import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  installStorage,
  ORDER,
  returnableLine,
} from "@/components/orders/returns/test-harness";
import {
  LINE_A,
  LINE_B,
  ORDER_ID,
  OTHER_RETURN_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/* T4b-1 fix round 1 — what the returns page says: which variant, who, and what an empty-looking list really is. */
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
const mocks = vi.hoisted(() => ({ fetchOrder: vi.fn(), readSession: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/api/returns", () => api);
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    ["admin", "operator", "viewer"].find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "en" }) }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: Page } = await import("./page");

const copy = en.returnCreateForm;
const facts = en.returnScreen;

type Json = Record<string, unknown>;
let world: Json;

const emptyWorld = (overrides: Json = {}) =>
  returnListJson({
    items: [],
    returnable: [returnableLine(LINE_A, 2), returnableLine(LINE_B, 1, 1)],
    ...overrides,
  });
const page = () => Page({ params: Promise.resolve({ orderId: ORDER_ID }) });

async function show() {
  const ui = await page();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(ui);
  });
  return view;
}

const SIZES = {
  ...ORDER,
  items: [
    { ...ORDER.items[0]!, name: "Mug", variantTitle: "Large" },
    { ...ORDER.items[1]!, name: "Mug", variantTitle: "Small" },
  ],
};
const heading = (number: number) =>
  screen.getByRole("heading", { name: facts.returnTitle.replace("{number}", String(number)) });
const card = (number: number) => within(heading(number).closest<HTMLElement>("[data-return]")!);

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  installStorage();
  world = emptyWorld();
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: world }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["operator"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
});

describe("two sizes of one product are told apart (blocker 10)", () => {
  beforeEach(() => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: SIZES });
  });

  it("names each create line with its variant and sends the chosen one", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await show();
    const small = within(screen.getByRole("group", { name: "Mug · Small" }));
    expect(screen.getByRole("group", { name: "Mug · Large" })).toBeInTheDocument();
    fireEvent.click(small.getByRole("checkbox"));
    fireEvent.change(small.getByLabelText(copy.reasonCodeLabel), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    });
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    await digestsSettled();
    expect(api.submitCreateReturn.mock.calls[0]![0]).toMatchObject({
      items: [{ orderItemRef: LINE_B }],
    });
  });

  it("names each returned line with its variant, each part isolated", async () => {
    world = emptyWorld({
      items: [returnJson({ items: [returnItemJson(), returnItemJson({ orderItemRef: LINE_B })] })],
    });
    await show();
    const large = card(1).getByRole("listitem", { name: "Mug · Large" });
    expect(card(1).getByRole("listitem", { name: "Mug · Small" })).toBeInTheDocument();
    expect([...large.querySelectorAll("p:first-child bdi")].map((b) => b.textContent)).toEqual([
      "Mug",
      "Large",
    ]);
  });
});

describe("who did it is you, or a staff member (blocker 11)", () => {
  const actor = "0f9d1c7a-staff-raw-id";
  const receipt = (kind: string, actorId = actor) => ({
    kind,
    actorId,
    receivedAt: "2026-12-02T10:00:00.000Z",
    note: null,
  });

  it.each([
    ["manual", facts.receivedBy],
    ["legacy_staff_receipt", facts.legacyReceipt],
  ])("on a %s receipt and on a rejection", async (kind, template) => {
    world = emptyWorld({
      items: [
        returnJson({
          status: "items_rejected",
          receipt: receipt(kind),
          receiptEvidence: "recorded",
          rejection: { actorId: actor, decidedAt: "2026-12-03T10:00:00.000Z", note: null },
        }),
      ],
    });
    await show();
    const text = document.body.textContent!;
    expect(text).toContain(template.split("{name}")[0]! + facts.staffMember);
    expect(text).toContain(facts.rejectedBy.split("{name}")[0]! + facts.staffMember);
    expect(document.body.innerHTML).not.toContain(actor);
  });

  it("says you for the viewer's own act", async () => {
    world = emptyWorld({
      items: [
        returnJson({
          status: "package_received",
          receipt: receipt("manual", "staff-1"),
          receiptEvidence: "recorded",
        }),
      ],
    });
    await show();
    expect(document.body.textContent).toContain(`Marked as received by ${facts.you} on`);
    expect(document.body.textContent).not.toContain(facts.staffMember);
  });
});

describe("staff are named where the server says their name (T4b-2)", () => {
  const at = "2026-12-02T10:00:00.000Z";
  const world4 = (actorId: string, actorLabel: string | undefined) => {
    const said = { actorId, ...(actorLabel === undefined ? {} : { actorLabel }) };
    return emptyWorld({
      items: [
        returnJson({
          status: "closed",
          receipt: { kind: "manual", receivedAt: at, note: null, ...said },
          receiptEvidence: "recorded",
          rejection: { decidedAt: at, note: null, ...said },
          acceptDecision: { decidedAt: at, ...said },
          items: [returnItemJson({ disposition: "discard" })],
        }),
      ],
    });
  };
  const sentences = [facts.receivedBy, facts.rejectedBy, en.returnAccept.acceptedBy];
  const saysEach = (name: string) => {
    for (const template of sentences)
      expect(document.body.textContent).toContain(template.split("{name}")[0]! + name);
  };

  it("shows the label, isolated for its direction, and never the id", async () => {
    world = world4("staff-9-raw-id", "عمر Omar");
    await show();
    saysEach("عمر Omar");
    const names = screen.getAllByText("عمر Omar");
    expect(names).toHaveLength(3);
    for (const name of names) {
      expect(name.tagName).toBe("BDI");
      expect(name).toHaveAttribute("dir", "auto");
    }
    expect(document.body.innerHTML).not.toContain("staff-9-raw-id");
  });

  it("says you for the viewer even when a label is sent", async () => {
    world = world4("staff-1", "Omar");
    await show();
    saysEach(facts.you);
    expect(screen.queryByText("Omar")).toBeNull();
  });

  it.each([
    ["no label (an older API)", undefined],
    ["a blank label", "  "],
    ["an address as the label", "omar@example.test"],
    ["the id itself as the label", "staff-9-raw-id"],
  ])("says a staff member with %s", async (_n, label) => {
    world = world4("staff-9-raw-id", label);
    await show();
    saysEach(facts.staffMember);
    expect(document.body.innerHTML).not.toContain("staff-9-raw-id");
    expect(document.body.textContent).not.toContain("@");
  });
});

describe("empty is only an empty, readable, open list (blocker 12)", () => {
  const nothing = () => screen.queryByText(facts.empty);

  it.each([
    ["blocked", { blocked: { code: "RETURN_REVIEW_REQUIRED", reasons: [] } }, facts.blocked],
    ["refusing", { createRefusal: "RETURN_ORDER_NOT_SHIPPED" }, facts.createRefused],
    ["unreadable", { unreadable: [{ returnId: RETURN_ID }] }, facts.unreadable],
  ])("an order with no rows that is %s says that, not empty", async (_n, overrides, said) => {
    world = emptyWorld(overrides);
    await show();
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(nothing()).toBeNull();
  });

  it("keeps every warning that applies, side by side", async () => {
    world = emptyWorld({
      unreadable: [{ returnId: RETURN_ID }],
      blocked: { code: "RETURN_REVIEW_REQUIRED", reasons: [] },
      createRefusal: "RETURN_ORDER_NOT_SHIPPED",
    });
    await show();
    for (const said of [facts.unreadable, facts.blocked, facts.createRefused])
      expect(screen.getByText(said)).toBeInTheDocument();
    expect(nothing()).toBeNull();
  });

  it("a failed refresh of an empty list says unavailable, not empty", async () => {
    const view = await show();
    expect(nothing()).toBeInTheDocument();
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "error" });
    const refreshed = await page();
    await act(async () => view.rerender(refreshed));
    expect(screen.getByText(facts.unavailable)).toBeInTheDocument();
    expect(nothing()).toBeNull();
  });

  it("marks the newest readable return without changing the order", async () => {
    world = emptyWorld({
      items: [
        returnJson({ rmaNumber: "RMA-1" }),
        returnJson({ id: OTHER_RETURN_ID, rmaNumber: "RMA-2" }),
      ],
    });
    await show();
    expect(card(1).getByText("RMA-1")).toBeInTheDocument();
    expect(card(2).getByText("RMA-2")).toBeInTheDocument();
    expect(card(1).queryByText(facts.newest)).toBeNull();
    expect(card(2).getByText(facts.newest)).toBeInTheDocument();
  });
});

describe("an older API's one return", () => {
  beforeEach(() => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "legacy" });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: SIZES });
  });

  it.each([
    ["none", { outcome: "not_found" }, en.orderDetail.returnsNotRequested],
    ["a failed read", { outcome: "error" }, en.orderDetail.returnsUnavailable],
  ])("says %s on its own", async (_n, answer, said) => {
    api.fetchReturnByOrder.mockResolvedValue(answer);
    await show();
    expect(screen.getByText(facts.legacy)).toBeInTheDocument();
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.submit })).toBeNull();
  });

  it("names the line with its variant", async () => {
    api.fetchReturnByOrder.mockResolvedValue({
      outcome: "ok",
      returnRequest: returnJson({ items: [returnItemJson({ orderItemRef: LINE_B })] }),
    });
    await show();
    expect(document.body.textContent).toContain("Mug · Small × 2");
  });
});
