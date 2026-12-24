import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReturnActionState } from "@/lib/returns/action-state";
import { en } from "@/messages/en";
import { OrderRefundDialog } from "./order-refund-dialog";
import { installStorage, onlyRecord, type FakeStorage } from "./returns/test-harness";

const { refundOrderAction } = vi.hoisted(() => ({ refundOrderAction: vi.fn() }));
vi.mock("@/app/orders/actions", () => ({ refundOrderAction }));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WHO = { tenantId: "tenant-1", principalId: "staff-1" };
const failed = (
  pending: "keep" | "clear" | "clear_if_new",
  message = "said",
): ReturnActionState => ({
  status: "error",
  message,
  fieldErrors: {},
  kind: "unknown",
  sent: true,
  pending,
});

type Props = Partial<Parameters<typeof OrderRefundDialog>[0]>;
const dialog = (props: Props = {}) => (
  <OrderRefundDialog
    orderId="order-1"
    description="Refund?"
    triggerLabel="Refund it"
    identity={WHO}
    balanceMinor={1000}
    t={en}
    {...props}
  />
);

let storage: FakeStorage;
beforeEach(() => {
  expect.hasAssertions();
  storage = installStorage();
  refundOrderAction.mockReset();
});
afterEach(cleanup);

const sent = (call: number) => refundOrderAction.mock.calls[call]?.[1] as FormData;
const attempt = (call: number) => sent(call).get("attemptId") as string;

/** Opens the dialog, confirms, and waits until it is answered and gone. */
async function press(answer: ReturnActionState | Error) {
  const before = refundOrderAction.mock.calls.length;
  if (answer instanceof Error) refundOrderAction.mockRejectedValueOnce(answer);
  else refundOrderAction.mockResolvedValueOnce(answer);
  fireEvent.click(screen.getByRole("button", { name: "Refund it" }));
  const open = await screen.findByRole("dialog");
  fireEvent.click(within(open).getByRole("button", { name: en.orderRefundDialog.confirm }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await screen.findByRole("button", { name: "Refund it" });
  expect(refundOrderAction).toHaveBeenCalledTimes(before + 1);
  expect(attempt(before)).toMatch(UUID);
}

describe("one refund keeps one attempt id until its end is known", () => {
  it("is a uuid, saved before anything is sent, with the page's account", async () => {
    render(dialog());
    let saved: string | undefined;
    refundOrderAction.mockImplementationOnce(() => {
      saved = onlyRecord(storage).key;
      return Promise.resolve({ status: "success" });
    });
    fireEvent.click(screen.getByRole("button", { name: "Refund it" }));
    fireEvent.click(await screen.findByRole("button", { name: en.orderRefundDialog.confirm }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(attempt(0)).toMatch(UUID);
    expect(saved).toBe(attempt(0));
    expect(sent(0).get("pageTenantId")).toBe("tenant-1");
    expect(sent(0).get("pagePrincipalId")).toBe("staff-1");
  });

  it("a lost answer says so, and the next press is the same refund", async () => {
    render(dialog());
    await press(new Error("connection lost"));
    expect(screen.getByRole("alert")).toHaveTextContent(en.refundState.lost);
    await press({ status: "success" });
    expect(attempt(1)).toBe(attempt(0));
  });

  it("not confirmed: the same id, also after the page was opened again", async () => {
    const { unmount } = render(dialog());
    await press(failed("keep", en.refundState.justSent));
    expect(screen.getByRole("alert")).toHaveTextContent(en.refundState.justSent);
    unmount();
    render(dialog());
    await press(failed("keep"));
    expect(attempt(1)).toBe(attempt(0));
  });

  it.each([
    ["paid", { status: "success" } as const],
    ["refused", failed("clear")],
    ["not this one", failed("clear_if_new")],
  ])("%s: over, so the next refund is a new one", async (_name, answer) => {
    render(dialog());
    await press(answer);
    expect(storage.data.size).toBe(0);
    await press(answer);
    expect(attempt(1)).not.toBe(attempt(0));
  });

  it('"not this one" does not end an attempt that may still be on its way', async () => {
    render(dialog());
    await press(failed("keep"));
    await press(failed("clear_if_new"));
    await press(failed("keep"));
    expect(new Set([attempt(0), attempt(1), attempt(2)]).size).toBe(1);
  });

  it.each([
    ["balance", { balanceMinor: 400 }],
    ["order", { orderId: "order-2" }],
    ["staff member", { identity: { ...WHO, principalId: "staff-2" } }],
    ["shop", { identity: { ...WHO, tenantId: "tenant-2" } }],
  ])("another %s is another refund", async (_name, props) => {
    const { rerender } = render(dialog());
    await press(failed("keep"));
    rerender(dialog(props));
    await press(failed("keep"));
    expect(attempt(1)).not.toBe(attempt(0));
  });

  it.each([
    ["the browser refuses storage", (): Props => ((storage.broken = true), {})],
    ["nobody is named", (): Props => ({ identity: { tenantId: null, principalId: "staff-1" } })],
    [
      "the saved attempt is unreadable",
      (): Props => ((storage.getItem = () => "not a record"), {}),
    ],
  ])("%s: still one id per refund while the page is open", async (_name, arrange) => {
    const props = arrange();
    render(dialog(props));
    await press(failed("keep"));
    await press(failed("clear"));
    await press({ status: "success" });
    await press({ status: "success" });
    expect(attempt(0)).toMatch(UUID);
    expect(attempt(1)).toBe(attempt(0));
    expect(attempt(2)).not.toBe(attempt(0));
    expect(attempt(3)).not.toBe(attempt(2));
  });

  it("two presses before the first is on its way send one refund", async () => {
    render(dialog());
    refundOrderAction.mockResolvedValue({ status: "success" });
    fireEvent.click(screen.getByRole("button", { name: "Refund it" }));
    const confirm = await screen.findByRole("button", { name: en.orderRefundDialog.confirm });
    act(() => {
      confirm.click();
      confirm.click();
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(refundOrderAction).toHaveBeenCalledTimes(1);
  });
});
