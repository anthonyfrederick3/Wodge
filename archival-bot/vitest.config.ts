import { defineConfig } from "vitest/config";

// The bot is a Node service — no jsdom, no React. Tests import from vitest
// explicitly (no globals). Live-server tests are separate (run by hand against a
// throwaway Synapse), so the default suite is pure + offline.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
