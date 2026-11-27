/**
 * Minimal flat ESLint config for the new architecture sources.
 *
 * The installed dependency set does not include ESLint yet, so CI should run
 * `npx eslint src worker` once it is added. The rule itself is covered by
 * `tests/fetch_lint.test.ts` through its dependency-free `analyzeSource()`.
 */
import noDirectCodeFetch from "./eslint-rules/no-direct-code-fetch.mjs";

export default [
  {
    files: ["src/**/*.ts", "src/**/*.tsx", "worker/src/**/*.ts"],
    ignores: ["src/execution/fetch.ts", "worker/src/**/*.d.ts"],
    plugins: {
      "one-agent": { rules: { "no-direct-code-fetch": noDirectCodeFetch } },
    },
    rules: {
      "one-agent/no-direct-code-fetch": "error",
    },
  },
];