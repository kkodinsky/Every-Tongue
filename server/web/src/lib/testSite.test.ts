import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isTestSite, markTestSite } from "./testSite";

const PAGES = ["index.html", "console/index.html", "listen.html", "remote.html"];

describe("the test site marker", () => {
  it("is on only when the build says exactly so", () => {
    expect([undefined, "", "false", "0", "yes"].map(isTestSite)).toEqual([false, false, false, false, false]);
    expect(isTestSite(" TRUE ")).toBe(true);
  });

  it.each(PAGES)("marks %s once, in its title, and keeps it out of search", (page) => {
    const html = markTestSite(readFileSync(resolve(__dirname, "../..", page), "utf8"));
    expect(html.match(/<title>TEST: /g)).toHaveLength(1);
    expect(html.match(/content="noindex, nofollow"/g)).toHaveLength(1);
    expect(html.match(/<div class="test-site"/g)).toHaveLength(1);
  });
});
