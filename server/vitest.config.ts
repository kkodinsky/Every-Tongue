import { defineConfig } from "vitest/config";

// Separate from vite.config.ts on purpose: the Vite app is rooted at web/,
// but the test run must also pick up the api/ function tests.
export default defineConfig({
  test: {
    // Every file under api/ is built as its own function, so its tests live
    // beside it rather than under web/. Left out of this list they simply never
    // ran, and a green suite would have meant nothing about them.
    include: ["api/**/*.test.ts", "bench/**/*.test.ts", "selfhost/**/*.test.ts", "web/src/**/*.test.ts"],
  },
});
