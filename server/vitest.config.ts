import { defineConfig } from "vitest/config";

// Separate from vite.config.ts on purpose: the Vite app is rooted at web/,
// but the test run must also pick up the api/ function tests.
export default defineConfig({
  test: {
    include: ["api/**/*.test.ts", "web/src/**/*.test.ts"],
  },
});
