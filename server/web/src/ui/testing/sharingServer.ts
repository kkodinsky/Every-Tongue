import type { SupabaseClient } from "@supabase/supabase-js";

type Args = Record<string, unknown>;

/// The account's other tables, which these tests don't use: any query on one,
/// however it is built up, gets no answer.
const unanswered = (): unknown => {
  const query: unknown = new Proxy({}, {
    get: (_, key) =>
      key === "then"
        ? (done: (answer: unknown) => void) => done({ data: null, error: { code: "PGRST000" } })
        : () => query,
  });
  return query;
};

/// The four sharing functions of 20261227120000_shared_transcripts.sql, by the
/// names and argument names the console must use. Anything else is an error,
/// as it is from the real server.
export class SharingServer {
  consent: string | null = null;
  lines = new Map<string, Args & { session: string }>();
  deleted = new Set<string>();
  calls: string[] = [];
  /// Names whose next calls get no answer, and whether they act all the same.
  down = new Map<string, "lost" | "acts">();
  /// Awaited before a named call is answered.
  hold = new Map<string, Promise<void>>();
  private consents = 0;

  readonly client = {
    from: () => unanswered(),
    rpc: (name: string, args: Args) => ({ abortSignal: () => this.answer(name, args) }),
  } as unknown as SupabaseClient;

  private async answer(name: string, args: Args): Promise<{ data: unknown; error: unknown }> {
    this.calls.push(name);
    const down = this.down.get(name);
    const data = down === "lost" ? undefined : this.run(name, args);
    await this.hold.get(name);
    if (down || data === undefined) return { data: null, error: { code: "PGRST000" } };
    return { data, error: null };
  }

  private run(name: string, args: Args): unknown {
    if (typeof args["church"] !== "string") return undefined;
    switch (name) {
      case "transcript_sharing":
        return this.consent;
      case "set_transcript_sharing":
        if (typeof args["wording"] !== "number") return undefined;
        if (args["share"] === true) this.consent ??= `consent-${++this.consents}`;
        else {
          this.consent = null;
          this.lines.clear();
        }
        return this.consent;
      case "share_transcript_lines": {
        if (args["consent"] !== this.consent) return "off";
        const session = String(args["session"]);
        if (this.deleted.has(session)) return "deleted";
        for (const line of args["entries"] as Args[]) this.lines.set(String(line["id"]), { ...line, session });
        return "stored";
      }
      case "delete_shared_session":
        this.deleted.add(String(args["session"]));
        for (const [id, line] of [...this.lines]) if (line.session === args["session"]) this.lines.delete(id);
        return null;
      default:
        return undefined;
    }
  }
}
