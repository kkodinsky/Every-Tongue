import { defineConfig } from "vitest/config";

// Separate from vite.config.ts on purpose: the Vite app is rooted at web/,
// but the test run must also pick up the api/ function tests.
export default defineConfig({
  test: {
    // lib/ holds code the api/ functions import but cannot contain — every
    // file under api/ is built as its own function, so a shared helper has to
    // live outside it. Left out of this list, the church-auth tests simply
    // never ran, and a green suite would have meant nothing about them.
    include: ["api/**/*.test.ts", "lib/**/*.test.ts", "web/src/**/*.test.ts"],
  },
});
