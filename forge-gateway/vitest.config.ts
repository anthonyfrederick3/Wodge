import { defineConfig } from "vitest/config";

/**
 * This package gates itself: the root Vitest run collects only `src/**` and
 * `packages/**`, and root ESLint ignores this directory. Run from
 * `npm run test:standalone`, which the CI gate calls.
 */
export default defineConfig({
  test: { globals: true, include: ["src/**/*.test.ts"] },
});
