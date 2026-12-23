import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { DialogSlotContext, useDialogSlot } from "./dialog-slot";

/** Two dialog owners under one page. */
function page() {
  const holder = { current: null as string | null };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <DialogSlotContext.Provider value={holder}>{children}</DialogSlotContext.Provider>
  );
  return {
    first: renderHook(useDialogSlot, { wrapper }),
    second: renderHook(useDialogSlot, { wrapper }),
  };
}

describe("one dialog slot for the page", () => {
  it("is held by one owner until that owner gives it back", () => {
    const { first, second } = page();
    expect(first.result.current.reserve()).toBe(true);
    expect(first.result.current.reserve()).toBe(false);
    expect(second.result.current.reserve()).toBe(false);
    act(() => second.result.current.release());
    expect(second.result.current.reserve()).toBe(false);
    act(() => first.result.current.release());
    expect(second.result.current.reserve()).toBe(true);
  });

  it("is given back when its owner leaves the screen", () => {
    const { first, second } = page();
    expect(first.result.current.reserve()).toBe(true);
    first.unmount();
    expect(second.result.current.reserve()).toBe(true);
  });
});
