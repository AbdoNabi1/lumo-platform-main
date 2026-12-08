import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The app's tsconfig uses `jsx: "preserve"` because Next.js owns the transform; under
  // Vitest there is no Next compiler, so ask esbuild for the automatic runtime directly.
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "./coverage",
      // Provisional floor. Opus measures `test:coverage` after Task 8 and sets each number to
      // floor(measured) - 2. Never copy admin-web's 29/57/70 baseline: that app is 30% covered by history.
      thresholds: {
        lines: 60,
        statements: 60,
        functions: 60,
        branches: 60,
      },
    },

    environment: "jsdom",
    // The CI coverage run (v8-instrumented jsdom) is slower than a local run; keep a generous ceiling.
    testTimeout: 20_000,
    globals: false,
    setupFiles: ["./vitest.setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
