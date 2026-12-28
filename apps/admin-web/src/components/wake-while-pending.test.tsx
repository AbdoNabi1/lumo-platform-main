import { Profiler } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WakeWhilePending } from "./wake-while-pending";

afterEach(() => vi.useRealTimers());

describe("WakeWhilePending", () => {
  it("wakes while pending even under inert, without rerendering its parent, and stops", () => {
    vi.useFakeTimers();
    let parents = 0;
    let leafCommits = 0;
    function Parent({ pending }: { pending: boolean }) {
      parents++;
      return (
        <div inert>
          <Profiler id="leaf" onRender={() => leafCommits++}>
            <WakeWhilePending pending={pending} />
          </Profiler>
        </div>
      );
    }
    const view = render(<Parent pending />);
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(300));
    expect(vi.getTimerCount()).toBe(1);
    act(() => vi.advanceTimersByTime(500));
    expect(parents).toBe(1);
    expect(leafCommits).toBe(3);
    view.rerender(<Parent pending={false} />);
    expect(vi.getTimerCount()).toBe(0);
    view.rerender(<Parent pending />);
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no timer when not pending", () => {
    vi.useFakeTimers();
    render(<WakeWhilePending pending={false} />);
    expect(vi.getTimerCount()).toBe(0);
  });
});
