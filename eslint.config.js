import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import jsxA11y from "eslint-plugin-jsx-a11y";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

export default tseslint.config(
  {
    // archival-bot is a standalone Node package with its OWN toolchain (its own
    // tsconfig/tsc + vitest under archival-bot/); it isn't in the client tsconfig
    // project, so the type-aware rules here can't resolve it. It gates itself.
    ignores: [
      "dist",
      "build",
      "coverage",
      "node_modules",
      "src-tauri/target",
      "archival-bot",
      // Gate themselves: own tsconfig, own vitest run. See acl-bridge/README.md.
      "acl-bridge",
      "board-identity",
      "chat-gateway-kit",
      "jam-sync",
      "identity-link",
      "workspace-gateway",
      "design-gateway",
      "forge-gateway",
      // Design-research docs ship a vendored paper-shaders build as a dossier
      // asset — research record, not app code.
      "docs",
      "**/*.tsbuildinfo",
    ],
  },
  {
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
      jsxA11y.flatConfigs.recommended,
      prettier,
    ],
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
      parserOptions: {
        project: ["./tsconfig.app.json", "./tsconfig.node.json", "./tsconfig.e2e.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs["recommended-latest"].rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      // Underscore-prefix marks intentionally unused args (interface
      // conformance methods that don't yet need the parameter).
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["**/*.test.{ts,tsx}", "src/test-setup.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    // Playwright E2E specs run in Node (not the browser bundle) + drive a real
    // page; relax the same rule the unit tests relax.
    files: ["e2e/**/*.ts", "playwright.config.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    files: ["vite.config.ts"],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    extends: [js.configs.recommended, prettier],
    files: ["**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: globals.node,
    },
  },
  {
    // public/ scripts ship to the browser verbatim (theme-init.js) — not Node.
    extends: [js.configs.recommended, prettier],
    files: ["public/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: globals.browser,
    },
  },
);
