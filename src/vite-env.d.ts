/// <reference types="vite/client" />

// Config for the opt-in real-homeserver integration suite
// (`src/data/web/WebDataLayer.integration.test.ts`). Set these in a gitignored
// `.env.local` (Vite loads it into `import.meta.env`) to run that suite against a
// real Synapse; when unset, the suite skips itself and the normal `vitest run`
// is unaffected. See `verification/README.md`.
interface ImportMetaEnv {
  readonly VITE_MATRIX_TEST_HS_URL?: string;
  readonly VITE_MATRIX_TEST_USER?: string;
  readonly VITE_MATRIX_TEST_PASSWORD?: string;
  // A second account, for the two-account flows (invites, denied-as-under-powered).
  readonly VITE_MATRIX_TEST_USER2?: string;
  readonly VITE_MATRIX_TEST_PASSWORD2?: string;
  // "1" makes selectDataLayer serve a seeded InMemoryDataLayer for Playwright E2E
  // (npm run dev:e2e). Unset in production → the branch is dead-code eliminated.
  readonly VITE_E2E?: string;
}
