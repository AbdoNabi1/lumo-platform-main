import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LINE_A, ORDER_ID, RETURN_ID } from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";
import { ReturnCreateForm } from "./return-create-form";
import { ReturnLifecycleActions } from "./return-lifecycle-actions";

/**
 * Wave 3b-1b-3, part T4a (A6-4) — the forms that are not yet rebuilt post no UI version, key or return version, so
 * whatever they submit must be refused with "reload" and reach no API at all. T4b replaces the forms and this file.
 */
const api = vi.hoisted(() => ({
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
vi.mock("@/lib/api/returns", () => api);
vi.mock("@/lib/api/orders", () => ({ fetchOrder: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => ({ value: "en" }) }),
}));

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
});

const item = {
  orderItemRef: LINE_A,
  productRef: "product-a",
  quantity: 2,
  reasonCode: "damaged",
  reasonNote: null,
  disposition: null,
};

function type(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function refusedWithoutACall(button: string): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: button }));
  expect(await screen.findByRole("alert")).toHaveTextContent(en.returnGuard.reloadRequired);
  expect(Object.values(api).flatMap((call) => call.mock.calls)).toEqual([]);
}

describe("outdated return forms fail closed", () => {
  it.each([
    ["requested", en.returnLifecycle.approve, undefined],
    ["approved", en.returnLifecycle.generateRma, en.returnLifecycle.rmaNumberLabel],
    ["rma_generated", en.returnLifecycle.recordReceipt, en.returnLifecycle.receiveSourceLabel],
    ["package_received", en.returnLifecycle.inspectionPass, undefined],
    [
      "inspection_completed",
      en.returnLifecycle.acceptItems,
      en.returnLifecycle.acceptDispositionLabel,
    ],
    ["items_accepted", en.returnLifecycle.resolve, undefined],
    ["items_rejected", en.returnLifecycle.advance, undefined],
  ])("at %s", async (status, button, field) => {
    render(
      <ReturnLifecycleActions
        orderId={ORDER_ID}
        returnId={RETURN_ID}
        status={status}
        items={[item]}
        t={en}
      />,
    );
    if (field !== undefined) type(field, "restock");
    await refusedWithoutACall(button);
  });

  it("the create form too", async () => {
    render(
      <ReturnCreateForm
        orderId={ORDER_ID}
        items={[{ id: LINE_A, productId: "product-a", name: "Mug", quantity: 2 } as never]}
        t={en}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox"));
    await refusedWithoutACall(en.returnCreateForm.submit);
  });
});
