import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";

// Vitest 3.2 (vitest-dev/vitest#8164, fixed only in v4 by #8297): birpc's fixed 60 s timer for the worker's
// `onTaskUpdate` call can fire before the main process's reply is read when the worker's event loop does not turn
// for 60 s (consecutive CPU-heavy tests chained on microtasks, slowed by a loaded CI runner): "Timeout calling
// onTaskUpdate" after every test passed. Turning the loop once per test bounds the gap between a send and the next
// loop turn to one test plus its hooks. Captured at load so a test's vi.useFakeTimers() cannot intercept it.
// Registered BEFORE `afterEach(cleanup)` on purpose: Vitest's default `sequence.hooks: "stack"` runs afterEach hooks
// in reverse registration order, so this yield runs LAST, after the test's own hooks and after the unmount.
const realSetImmediate = globalThis.setImmediate;
afterEach(
  () =>
    new Promise<void>((resolve) => {
      realSetImmediate(() => {
        resolve();
      });
    }),
);

// Testing Library only auto-registers cleanup when Vitest globals are on; this suite runs
// with `globals: false`, so unmount between tests explicitly.
afterEach(cleanup);

// `findBy*` and `waitFor` give up after 1s by default. On a loaded CI runner (the whole monorepo's
// suites at once) server-action mocks and transitions settle later than that, and a different
// test failed on each run. 5s is still far under the 20s test timeout.
configure({ asyncUtilTimeout: 5000 });
