export interface Named { id: string; names: readonly string[] }
export type Route =
  | { kind: "cancel" }
  | { kind: "new" }
  | { kind: "prompt"; agentId?: string; projectId?: string; text: string };

const escape = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").join("[\\s.-]*");
const LEAD = "^(?:(?:hey|ok|okay|please)[\\s,]+)?";

/** Rules only: a request that matches none of them goes, unchanged, to the selected agent and project. */
export function route(input: string, agents: Named[], projects: Named[]): Route {
  const text = input.trim();
  const bare = text.toLowerCase().replace(/[.!?,]+/g, "").trim();
  if (/^(cancel|stop|cancel that|stop that|never ?mind|cancel the task)$/.test(bare)) return { kind: "cancel" };
  if (/^(start |begin |open )?(a )?(new|fresh) (session|conversation|chat)$/.test(bare)) return { kind: "new" };
  for (const p of projects) for (const name of p.names) {
    if (new RegExp(`${LEAD}(?:switch to|use|open|go to)\\s+(?:the\\s+)?(?:project\\s+)?${escape(name)}(?:\\s+project)?[.!]?$`, "i").test(text)) return { kind: "prompt", projectId: p.id, text: "" };
  }
  const pairs = agents.flatMap((a) => a.names.map((name) => ({ id: a.id, name }))).sort((a, b) => b.name.length - a.name.length);
  for (const { id, name } of pairs) {
    const m = new RegExp(`${LEAD}(?:ask|tell|use|have|switch to)\\s+${escape(name)}\\b[\\s,.:!]*(?:(?:to|and)\\s+)?([\\s\\S]*)$`, "i").exec(text);
    if (m) return { kind: "prompt", agentId: id, text: m[1]!.trim() };
  }
  return { kind: "prompt", text };
}
