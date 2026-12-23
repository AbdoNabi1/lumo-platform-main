// @vitest-environment node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

// Guards patches/next@15.5.28.patch (docs/DECISIONS.md D-074). It runs React's own
// pingSuspendedRoot, cut out of the client bundle that the installed `next` serves.

const WHY =
  "Next's bundled React drops a ping that arrives during a render, so a server action or " +
  "router.refresh() can succeed and never paint (facebook/react#37830, #37805, fixed by #36134). " +
  "patches/next@15.5.28.patch adds that fix (pnpm-workspace.yaml > patchedDependencies). " +
  "Drop the patch only when the installed Next bundles React 19.3 or later.";

const compiled = join(
  dirname(createRequire(import.meta.url).resolve("next/package.json")),
  "dist",
  "compiled",
);

const RENDER_CONTEXT = 2;
const SUSPENDED_WITH_DELAY = 4;
const LANE = 2048;

function ping(channel: string, executionContext: number) {
  const dir = join(compiled, channel);
  const entry = /require\('(\.\/cjs\/react-dom-client\.production\.js)'\)/.exec(
    readFileSync(join(dir, "client.js"), "utf8"),
  )?.[1];
  expect(entry, `${channel}/client.js no longer names its production build`).toBeDefined();
  const source = readFileSync(join(dir, entry!), "utf8");
  const start = source.indexOf("function pingSuspendedRoot(");
  expect(start, `pingSuspendedRoot is gone from ${channel}. ${WHY}`).toBeGreaterThan(-1);
  const fn = source.slice(start, source.indexOf("\nfunction ", start + 1));

  const root = { pingCache: null, pingedLanes: 0, suspendedLanes: LANE, warmLanes: 0 };
  const react = {
    root,
    executionContext,
    workInProgressRoot: root,
    workInProgressRootRenderLanes: LANE,
    workInProgressRootExitStatus: SUSPENDED_WITH_DELAY,
    workInProgressRootPingedLanes: 0,
    workInProgressSuspendedRetryLanes: 0,
    globalMostRecentFallbackTime: 0,
    now: () => 0,
    prepareFreshStack: vi.fn(),
    ensureRootIsScheduled: () => undefined,
  };
  runInNewContext(`${fn}\npingSuspendedRoot(root, null, ${LANE});`, react);
  return react;
}

describe.each(["react-dom", "react-dom-experimental"])(
  "%s served by next in production",
  (channel) => {
    it("records a ping that arrives during a render", () => {
      const react = ping(channel, RENDER_CONTEXT);
      expect(react.workInProgressRootPingedLanes, WHY).toBe(LANE);
      expect(react.prepareFreshStack).not.toHaveBeenCalled();
    });

    it("restarts the render for a ping that arrives outside one", () => {
      const react = ping(channel, 0);
      expect(react.prepareFreshStack).toHaveBeenCalledWith(react.root, 0);
    });
  },
);
