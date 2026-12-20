// ESLint flat config for the COVENANT monorepo (ESLint 9).
//
// Scope: the hand-written TypeScript in the SDK, CLI, monitoring, ElizaOS
// plugin and shared-types packages. Generated output (dist, artifacts,
// typechain-types) and the Solidity tree are not linted here.
//
// Rules are typescript-eslint's recommended set. `no-explicit-any` is kept as
// an error; the packages in scope are clean under it. Anything that has to be
// suppressed is suppressed at the line with a reason, not disabled per package.

import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/artifacts/**",
      "**/cache/**",
      "**/typechain-types/**",
      "**/coverage/**",
      "**/*.d.ts",
      "**/*.d.mts",
      "**/*.config.mjs",
      "**/*.config.cjs",
      "contracts/**",
      "agents/**",
      "examples/**",
      "mcp/**",
      "scripts/**",
      // The proof harness is plain ESM run by node, not part of the TS packages.
      "proof/**",
      // The calibration runner is plain ESM run by node as well.
      "verifier/**",

    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The standing money harness: plain ESM run by node against a chain, not part
    // of the TypeScript packages. Linted with the node globals it actually uses,
    // rather than ignored, so a genuine mistake in it still fails CI.
    files: ["audit/**/*.mjs", "monitoring/scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        console: "readonly",
        process: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        TextEncoder: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
      },
    },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        console: "readonly",
        process: "readonly",
        Buffer: "readonly",
        URL: "readonly",
        TextEncoder: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        fetch: "readonly",
      },
    },
    rules: {
      // Unused arguments are common in interface-shaped handlers; keep the
      // check but allow the underscore convention.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
    },
  },
);
