// Lint config (BUILD_SPEC.md 19.2, step 33). Dev-only: ESLint and its plugins
// are devDependencies and never load inside the trading process, so Section 7's
// four-runtime-dependency lock is untouched.
//
// Deliberately close to the recommended sets — the point is to catch real
// mistakes (floating promises, unused code, unsafe `any` flowing into order
// math), not to relitigate style. Prettier owns formatting; nothing here
// duplicates it.

import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // This config file is outside tsconfig's `include`, so only the untyped
  // rules apply to it — everything typed below is scoped to src/.
  { ignores: ["dist/**", "archive/**", "node_modules/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((c) => ({ ...c, files: ["src/**/*.ts", "src/**/*.tsx"] })),
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // An unawaited exchange call is a real fund-safety bug in this codebase.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      // Underscore-prefixed args are the established "intentionally unused" mark.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      // Exchange payloads arrive as `unknown` and get narrowed by hand all over
      // binanceRest/binanceWs; these would fire on every such narrowing without
      // finding anything the type-checker doesn't already cover.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/restrict-template-expressions": "off",
      // Ports are async by contract (gateway, alerts, the engine's work queue);
      // implementations that happen to be synchronous — the shadow exchange in
      // index.ts, the backtest kline source — still have to return a promise.
      // The rule flags every one of them and finds no real defect.
      "@typescript-eslint/require-await": "off",
      // `!` and explicit casts are used here to state an invariant the reader
      // needs (e.g. "a paired buy exists whenever hasBuy"), even where the
      // checker already knows it. Stripping them for lint's sake would mean
      // editing engine.ts's fill math for cosmetics — see 19.2 on step 32.
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
    },
  },
  {
    // The web control page (21.2) is browser code: no bundler, no build step,
    // served as-is. It runs in a document, not in Node.
    files: ["web/**/*.js"],
    languageOptions: {
      globals: {
        document: "readonly",
        window: "readonly",
        fetch: "readonly",
        location: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        // Built into every supported browser; declaring it keeps the lint
        // environment aligned with the no-bundler control page's real host.
        URLSearchParams: "readonly",
      },
    },
  },
  {
    // Tests assert on deliberately wrong shapes and hand-built fakes.
    files: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      // node:test's `test()` returns a promise the runner owns; every call site
      // in every test file would otherwise be a false positive.
      "@typescript-eslint/no-floating-promises": "off",
      // Fake `fetch` stubs stringify their `RequestInfo | URL` argument, which
      // is always a string or URL in these tests.
      "@typescript-eslint/no-base-to-string": "off",
    },
  },
);
