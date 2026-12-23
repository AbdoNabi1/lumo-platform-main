import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { DialogSlotContext } from "./dialog-slot";
import { useConfirm, type Asked } from "./use-confirm";

const asked = (basis: string): Asked<string> => ({ basis, mode: "first", payload: basis });

function owner(holder: { current: string | null }) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <DialogSlotContext.Provider value={holder}>{children}</DialogSlotContext.Provider>
  );
  return renderHook(
    ({ now }: { now: Asked<string> | null }) =>
      useConfirm({ now, over: false, busy: false, succeeded: false }),
    { wrapper, initialProps: { now: asked("a") as Asked<string> | null } },
  );
}

describe("the page's dialog slot and a confirm", () => {
  it("gives the slot back when what was asked is gone before the dialog could show", () => {
    const holder = { current: null as string | null };
    const view = owner(holder);
    act(() => {
      view.result.current.ask();
      view.rerender({ now: asked("b") });
    });
    expect(view.result.current.ticket).toBeNull();
    expect(holder.current).toBeNull();
    act(() => view.result.current.ask());
    expect(view.result.current.ticket?.payload).toBe("b");
    expect(holder.current).not.toBeNull();
  });

  it("holds the slot while it is open, and gives it back when it closes by itself", () => {
    const holder = { current: null as string | null };
    const view = owner(holder);
    act(() => view.result.current.ask());
    expect(holder.current).not.toBeNull();
    view.rerender({ now: null });
    expect(view.result.current.ticket).toBeNull();
    expect(holder.current).toBeNull();
  });
});
