import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { BulkProductResult } from "@/lib/products/bulk-status";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { ProductsBulkBar } from "./products-bulk-bar";
import {
  ProductSelectCheckbox,
  ProductsSelectionProvider,
  useProductsSelection,
} from "./products-selection";

const mocks = vi.hoisted(() => ({ run: vi.fn(), prepare: vi.fn(), search: "" }));

vi.mock("@/app/products/actions", () => ({
  runBulkProductStatusAction: mocks.run,
  prepareBulkProductStatusAction: mocks.prepare,
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

const products = [
  { id: "p1", name: "Plush Bear" },
  { id: "p2", name: "Plain Cup" },
  { id: "p3", name: "Old Mug" },
];
const everyone = { canPublish: true, canArchive: true };

beforeEach(() => {
  expect.hasAssertions();
  mocks.run.mockReset();
  mocks.prepare
    .mockReset()
    .mockImplementation(async ({ target, ids }: { target: string; ids: string[] }) => ({
      status: "ok",
      results: [],
      attempts: ids.map((id) => ({
        id,
        from: target === "draft" ? "published" : "draft",
        transition: target === "draft" ? "unpublish" : target === "active" ? "publish" : "archive",
        key: `op-${id}`,
      })),
    }));
  mocks.search = "";
});
afterEach(cleanup);

function Ids() {
  return <span data-testid="ids">{useProductsSelection().ids.join(",")}</span>;
}

function mount(permissions = everyone, t: Dictionary = en, locale: "en" | "ar" = "en") {
  return render(
    <ProductsSelectionProvider>
      {products.map((product) => (
        <ProductSelectCheckbox key={product.id} productId={product.id} name={product.name} t={t} />
      ))}
      <ProductsBulkBar products={products} permissions={permissions} t={t} locale={locale} />
      <Ids />
    </ProductsSelectionProvider>,
  );
}

function pick(...names: string[]) {
  for (const name of names)
    fireEvent.click(screen.getByRole("checkbox", { name: `Select ${name}` }));
}

function deferred() {
  let resolve!: (value: BulkProductResult) => void;
  const promise = new Promise<BulkProductResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("ProductsBulkBar", () => {
  it("reuses the frozen attempt after a lost response and blocks conflicting targets", async () => {
    const attempt = { id: "p1", from: "draft", transition: "publish", key: "op-1" };
    mocks.prepare.mockResolvedValue({ status: "ok", attempts: [attempt], results: [] });
    mocks.run.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({
      status: "ok",
      results: [{ id: "p1", outcome: "refused", message: "refused" }],
    });
    mount();
    pick("Plush Bear");
    fireEvent.click(screen.getByRole("button", { name: "Set as active" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Set as draft" })).toBeDisabled();
    // the alert is committed before the transition settles; a click while still pending is ignored
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Set as active" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Set as active" }));
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    expect(mocks.run.mock.calls[0]?.[0]).toEqual(mocks.run.mock.calls[1]?.[0]);
    expect(mocks.run.mock.calls[0]?.[0].attempts).toEqual([attempt]);
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
  });
  it("keeps the unresolved attempt through a transport refusal of its replay, then releases it", async () => {
    const attempt = { id: "p1", from: "draft", transition: "publish", key: "op-1" };
    mocks.prepare.mockResolvedValue({ status: "ok", attempts: [attempt], results: [] });
    const refusedOnReplay = {
      status: "ok",
      results: [{ id: "p1", outcome: "refused", message: "Not allowed" }],
    };
    mocks.run
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(refusedOnReplay)
      .mockResolvedValueOnce(refusedOnReplay)
      .mockResolvedValueOnce({
        status: "ok",
        results: [{ id: "p1", outcome: "saved", from: "draft", to: "active" }],
      });
    mount();
    pick("Plush Bear");
    const setActive = () => screen.getByRole("button", { name: "Set as active" });
    const retry = async (calls: number) => {
      await waitFor(() => expect(setActive()).toBeEnabled());
      fireEvent.click(setActive());
      await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(calls));
      await waitFor(() => expect(setActive()).toBeEnabled());
    };
    fireEvent.click(setActive());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));
    await retry(2);
    // a 403 on the replay says nothing about whether op-1 committed: still the same attempt
    expect(screen.getByRole("button", { name: "Set as draft" })).toBeDisabled();
    await retry(3);
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(mocks.run.mock.calls.map((call) => call[0].attempts)).toEqual([
      [attempt],
      [attempt],
      [attempt],
    ]);
    await waitFor(() => expect(setActive()).toBeEnabled());
    fireEvent.click(setActive());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(4));
    // the validated success resolved it: the product left the selection and nothing stays frozen
    await waitFor(() => expect(screen.getByTestId("ids")).toHaveTextContent(/^$/));
    expect(screen.getByRole("button", { name: "Set as draft" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Set as active" })).toBeDisabled();
  });
  it("releases the attempt when the replay proves the earlier write did not apply", async () => {
    let sequence = 0;
    mocks.prepare.mockImplementation(async () => ({
      status: "ok",
      results: [],
      attempts: [{ id: "p1", from: "draft", transition: "publish", key: `op-${++sequence}` }],
    }));
    mocks.run.mockRejectedValueOnce(new Error("network")).mockResolvedValue({
      status: "ok",
      results: [{ id: "p1", outcome: "refused", message: "Gone", provesNoEffect: true }],
    });
    mount();
    pick("Plush Bear");
    const setActive = () => screen.getByRole("button", { name: "Set as active" });
    fireEvent.click(setActive());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(setActive()).toBeEnabled());
    fireEvent.click(setActive());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(setActive()).toBeEnabled());
    expect(screen.getByRole("button", { name: "Set as draft" })).toBeEnabled();
    fireEvent.click(setActive());
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(3));
    expect(mocks.run.mock.calls[2]?.[0].attempts[0].key).toBe("op-2");
  });
  it("prepares a new key after a definitive refusal", async () => {
    let sequence = 0;
    mocks.prepare.mockImplementation(async () => ({
      status: "ok",
      results: [],
      attempts: [{ id: "p1", from: "draft", transition: "publish", key: `op-${++sequence}` }],
    }));
    mocks.run.mockResolvedValue({
      status: "ok",
      results: [{ id: "p1", outcome: "refused", message: "refused" }],
    });
    mount();
    pick("Plush Bear");
    fireEvent.click(screen.getByRole("button", { name: "Set as active" }));
    await screen.findByText("refused", { exact: false });
    // results render before the transition settles; a click while still pending is ignored
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Set as active" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Set as active" }));
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    expect(mocks.run.mock.calls[0]?.[0].attempts[0].key).not.toBe(
      mocks.run.mock.calls[1]?.[0].attempts[0].key,
    );
  });
  it("renders nothing until something is selected", () => {
    mount();
    expect(screen.queryByRole("toolbar")).toBeNull();
    pick("Plush Bear");
    expect(
      screen.getByRole("toolbar", { name: "Bulk actions for the selected products" }),
    ).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("offers only what the role may do", () => {
    const { unmount } = mount({ canPublish: true, canArchive: false });
    pick("Plush Bear");
    expect(screen.getByRole("button", { name: "Set as active" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set as draft" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    unmount();

    mount({ canPublish: false, canArchive: true });
    pick("Plush Bear");
    expect(screen.queryByRole("button", { name: "Set as active" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Set as draft" })).toBeNull();
    expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument();
  });

  it("Set as draft sends the selected ids; saved ones leave the selection", async () => {
    mocks.run.mockResolvedValue({
      status: "ok",
      results: [
        { id: "p1", outcome: "saved", from: "published", to: "draft" },
        { id: "p2", outcome: "noop" },
      ],
    } satisfies BulkProductResult);
    mount();
    pick("Plush Bear", "Plain Cup");

    fireEvent.click(screen.getByRole("button", { name: "Set as draft" }));

    await waitFor(() =>
      expect(mocks.run).toHaveBeenCalledWith(
        expect.objectContaining({ target: "draft", ids: ["p1", "p2"] }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("1 updated · 1 unchanged"),
    );
    expect(screen.getByTestId("ids")).toHaveTextContent("");
    // the toolbar stays mounted for the result, with the selection already empty
    expect(screen.getByRole("toolbar")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set as draft" })).toBeDisabled();
  });

  it("failed results stay listed and selected after the refresh, named in <bdi dir=auto>", async () => {
    mocks.run.mockResolvedValue({
      status: "ok",
      results: [
        { id: "p1", outcome: "saved", from: "draft", to: "active" },
        { id: "p2", outcome: "refused", message: "Restore isn't available yet" },
        { id: "p3", outcome: "unknown", message: "We couldn't confirm this change. Try again." },
      ],
    } satisfies BulkProductResult);
    const view = mount();
    pick("Plush Bear", "Plain Cup", "Old Mug");

    fireEvent.click(screen.getByRole("button", { name: "Set as active" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("1 updated · 2 need attention"),
    );

    expect(screen.getByTestId("ids")).toHaveTextContent("p2,p3");
    const status = screen.getByRole("status");
    const cup = within(status).getByText("Plain Cup");
    expect(cup.tagName).toBe("BDI");
    expect(cup).toHaveAttribute("dir", "auto");
    expect(status).toHaveTextContent("Plain Cup — Restore isn't available yet");
    expect(status).toHaveTextContent("Old Mug — We couldn't confirm this change. Try again.");

    // the same URL re-renders after the server action's revalidation: still selected and listed
    view.rerender(
      <ProductsSelectionProvider>
        {products.map((product) => (
          <ProductSelectCheckbox
            key={product.id}
            productId={product.id}
            name={product.name}
            t={en}
          />
        ))}
        <ProductsBulkBar products={products} permissions={everyone} t={en} locale="en" />
        <Ids />
      </ProductsSelectionProvider>,
    );
    expect(screen.getByRole("checkbox", { name: "Select Plain Cup" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select Old Mug" })).toBeChecked();
    expect(screen.getByRole("status")).toHaveTextContent("Plain Cup");
  });

  it("a forbidden or invalid run shows its message and keeps the selection", async () => {
    mocks.run.mockResolvedValue({
      status: "forbidden",
      message: "You don't have permission to change product status.",
    });
    mount();
    pick("Plush Bear");
    fireEvent.click(screen.getByRole("button", { name: "Set as active" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission");
    expect(screen.getByTestId("ids")).toHaveTextContent("p1");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a thrown action ends as the error state, not as a Working… that never clears", async () => {
    mocks.run.mockRejectedValue(new Error("network"));
    mount();
    pick("Plush Bear");
    fireEvent.click(screen.getByRole("button", { name: "Set as draft" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong");
    await waitFor(() => expect(screen.queryByText("Working…")).toBeNull());
    expect(screen.getByTestId("ids")).toHaveTextContent("p1");
  });

  it("Clear selection empties it", () => {
    mount();
    pick("Plush Bear", "Plain Cup");
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(screen.getByTestId("ids")).toHaveTextContent("");
    expect(screen.queryByRole("toolbar")).toBeNull();
  });
});

describe("ProductsBulkBar archive dialog", () => {
  it("Archive opens the real Dialog: title, description, initial focus on Cancel", async () => {
    mount();
    pick("Plush Bear", "Plain Cup");

    fireEvent.click(screen.getByRole("button", { name: "Archive" }));

    const dialog = await screen.findByRole("dialog", { name: "Archive 2 products?" });
    expect(dialog).toHaveTextContent("Archived products are hidden from your store.");
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("a single product reads as 'Archive this product?'", async () => {
    mount();
    pick("Plush Bear");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(
      await screen.findByRole("dialog", { name: "Archive this product?" }),
    ).toBeInTheDocument();
  });

  it("Escape and Cancel retain the selection, restore focus to the trigger and keep the toolbar mounted", async () => {
    mount();
    pick("Plush Bear", "Plain Cup");
    const trigger = screen.getByRole("button", { name: "Archive" });

    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByTestId("ids")).toHaveTextContent("p1,p2");
    expect(screen.getByRole("toolbar")).toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByTestId("ids")).toHaveTextContent("p1,p2");
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("confirm archives; while it runs nothing can dismiss the dialog or start another; completion closes it once", async () => {
    const pending = deferred();
    mocks.run.mockReturnValue(pending.promise);
    mount();
    pick("Plush Bear", "Plain Cup");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(mocks.run).toHaveBeenCalledWith(
        expect.objectContaining({ target: "archived", ids: ["p1", "p2"] }),
      ),
    );

    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled(),
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    // the title keeps naming the products it was opened for, even if the selection shrinks meanwhile
    expect(dialog).toHaveTextContent("Archive 2 products?");
    // the bar's own Archive trigger is disabled for the duration, so no second dialog can be opened
    const trigger = screen
      .getAllByRole("button", { name: "Archive", hidden: true })
      .find((button) => button.closest('[role="toolbar"]') !== null);
    expect(trigger).toBeDisabled();

    await act(async () => {
      pending.resolve({
        status: "ok",
        results: [
          { id: "p1", outcome: "saved", from: "published", to: "archived" },
          {
            id: "p2",
            outcome: "refused",
            message: "That isn't allowed right now. Open the product to see why.",
          },
        ],
      });
      await pending.promise;
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("ids")).toHaveTextContent("p2");
    expect(screen.getByRole("toolbar")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("1 updated · 1 need attention");
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });

  it("after an all-saved archive focus lands on the result's Dismiss, not on a vanished node", async () => {
    mocks.run.mockResolvedValue({
      status: "ok",
      results: [{ id: "p1", outcome: "saved", from: "draft", to: "archived" }],
    } satisfies BulkProductResult);
    mount();
    pick("Plush Bear");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Archive" }),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByTestId("ids")).toHaveTextContent("");
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toHaveFocus());
    expect(screen.getByRole("toolbar")).toBeInTheDocument();
  });

  it("the Arabic dialog uses the locale's plural forms", async () => {
    mount(everyone, ar, "ar");
    fireEvent.click(screen.getByRole("checkbox", { name: "اختار Plush Bear" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "اختار Plain Cup" }));
    fireEvent.click(screen.getByRole("button", { name: "أرشفة" }));
    expect(await screen.findByRole("dialog", { name: "تأرشف المنتجين دول؟" })).toBeInTheDocument();
  });
});
