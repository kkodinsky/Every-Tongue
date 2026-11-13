import { describe, expect, it } from "vitest";
import { languageRows } from "./languageRows";
import type { RoomFeed } from "./signaling";

const feed = (code: string, onDemand = false): RoomFeed => ({
  code,
  name: code,
  ...(onDemand ? { onDemand: true } : {}),
});

describe("languageRows", () => {
  const room = [feed("en"), feed("ru"), feed("ko", true), feed("de", true)];

  it("puts the phone's language first, then what the service is speaking", () => {
    const rows = languageRows(room, "ru-RU", true);
    expect(rows.primary.map((l) => l.code)).toEqual(["ru", "en"]);
    expect(rows.more.map((l) => l.code)).toEqual(["ko", "de"]);
    expect(rows.mine).toBe("ru");
  });

  it("leads with the phone's language even when it would start on request", () => {
    const rows = languageRows(room, "ko", true);
    expect(rows.primary.map((l) => l.code)).toEqual(["ko", "en", "ru"]);
    expect(rows.mine).toBe("ko");
  });

  it("offers only the running languages up front to a phone the room cannot speak to", () => {
    const rows = languageRows(room, "sw", true);
    expect(rows.primary.map((l) => l.code)).toEqual(["en", "ru"]);
    expect(rows.mine).toBeNull();
  });

  it("claims nothing is running when the room could not be read", () => {
    const all = [feed("en"), feed("ru"), feed("de")];
    const rows = languageRows(all, "de-AT", false);
    expect(rows.primary.map((l) => l.code)).toEqual(["de"]);
    expect(rows.more.map((l) => l.code)).toEqual(["en", "ru"]);
  });

  it("shows every row rather than hiding the whole menu behind one button", () => {
    const all = [feed("en"), feed("ru")];
    const rows = languageRows(all, "sw", false);
    expect(rows.primary).toHaveLength(2);
    expect(rows.more).toEqual([]);
  });
});
