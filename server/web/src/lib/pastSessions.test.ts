import { describe, expect, it } from "vitest";
import { sessionCounts, sessionDay, sessionSpan } from "./pastSessions";

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
const session = (lines: number, errors: number) => ({
  id: "s1",
  startedAtMs: at(2026, 11, 22, 10, 2),
  endedAtMs: at(2026, 11, 22, 11, 34),
  lines,
  errors,
});

describe("past session labels", () => {
  it("names the day, with the year only when it is not this one", () => {
    expect(sessionDay(at(2026, 11, 22, 10, 2), at(2026, 11, 29, 9, 0))).toBe("Sun 22 Nov");
    expect(sessionDay(at(2026, 12, 27, 10, 2), at(2027, 1, 3, 9, 0))).toBe("Sun 27 Dec 2026");
  });

  it("gives the span in the console's own clock, zero-padded", () => {
    expect(sessionSpan(session(1, 0))).toBe("10:02–11:34");
    expect(sessionSpan({ ...session(1, 0), startedAtMs: at(2026, 11, 22, 9, 5), endedAtMs: at(2026, 11, 22, 9, 5) })).toBe(
      "09:05–09:05",
    );
  });

  it("counts lines, and mentions errors only when there were some", () => {
    expect(sessionCounts(session(142, 3))).toEqual({ lines: "142 lines", errors: "3 errors" });
    expect(sessionCounts(session(1, 1))).toEqual({ lines: "1 line", errors: "1 error" });
    expect(sessionCounts(session(40, 0))).toEqual({ lines: "40 lines", errors: null });
  });
});
