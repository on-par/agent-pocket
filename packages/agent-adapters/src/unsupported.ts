import type { AgentAdapter, Availability, RunResult } from "./types.ts";

/** Names an agent the user may ask for that AgentPocket cannot drive, so it can say why instead of misrouting. */
export class UnsupportedAdapter implements AgentAdapter {
  readonly kind = "chat" as const;
  readonly cost = "subscription" as const;
  readonly capabilities = { sessions: false, streaming: false, cancel: false, approvals: "none", nativeSessions: false, reattach: false } as const;
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly #reason: string;

  constructor(id: string, name: string, aliases: string[], reason: string) {
    this.id = id; this.name = name; this.aliases = aliases; this.#reason = reason;
  }

  async probe(): Promise<Availability> { return { available: false, detail: this.#reason }; }
  async run(): Promise<RunResult> { throw new Error(this.#reason); }
}
