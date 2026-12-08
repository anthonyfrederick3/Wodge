import { defineConfig } from "vitest/config";

/**
 * This package gates itself: the root Vitest run collects only `src/**` and
 * `packages/**`, and root ESLint ignores this directory.
 */
export default defineConfig({
  test: { globals: true, include: ["src/**/*.test.ts"] },
});
