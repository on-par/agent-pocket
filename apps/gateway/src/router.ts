export interface Named { id: string; names: readonly string[] }
export type Route =
  | { kind: "cancel"; all: boolean }
  | { kind: "new" | "status" | "projects" | "repeat" | "show" | "hide" }
  | { kind: "step"; step: 1 | -1 }
  | { kind: "unknown-project"; name: string }
  | { kind: "prompt"; agentId?: string; projectId?: string; text: string };

const escape = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").join("[\\s.-]*");
const LEAD = "^(?:(?:hey|ok|okay|please)[\\s,]+)?";
const GO = "(?:switch to|change to|go to|jump to|move to|open|use|work on)";

/** Whole utterances that control the pocket itself. */
const COMMANDS: [RegExp, Route][] = [
  [/^(stop|cancel) (everything|all|all of (it|them))$/, { kind: "cancel", all: true }],
  [/^(cancel|stop|cancel that|stop that|never ?mind|cancel the task)$/, { kind: "cancel", all: false }],
  [/^(start |begin |open )?(a )?(new|fresh) (session|conversation|chat)$/, { kind: "new" }],
  [/^(status|status report|what are you (doing|working on)|what is (running|going on)|whats (running|going on|the status)|which project( is this| am i in)?|what project( is this| am i in)?|where am i)$/, { kind: "status" }],
  [/^((list|what are) (my |the |all )?projects|(what|which) projects (do i have|are there|can i use))$/, { kind: "projects" }],
  [/^(go to |switch to )?(the )?next project$/, { kind: "step", step: 1 }],
  [/^(go to |switch to )?(the )?(previous|last) project$/, { kind: "step", step: -1 }],
  [/^(repeat( that)?|say (that|it) again|what did you say|what was that)$/, { kind: "repeat" }],
  [/^(show|let me (read|see))( me)?( (that|it|this|the (text|reply|answer|details|result)))?( on( the)? screen)?$/, { kind: "show" }],
  [/^(hide|close)( (that|it|this|the (text|reply|answer|details|result)))?$/, { kind: "hide" }],
];

/** Rules only: a request that matches none of them goes, unchanged, to the selected agent and project. */
export function route(input: string, agents: Named[], projects: Named[]): Route {
  const text = input.trim();
  const bare = text.toLowerCase().replace(/[.!?,']+/g, "").replace(/^(hey|ok|okay|please) /, "").replace(/ please$/, "").trim();
  for (const [pattern, result] of COMMANDS) if (pattern.test(bare)) return result;

  for (const { id, name } of longestFirst(projects)) {
    const named = `(?:the\\s+)?(?:project\\s+)?${escape(name)}(?:\\s+project)?`;
    const go = new RegExp(`${LEAD}${GO}\\s+${named}(?:[.!]?$|[,.]?\\s+(?:and|then)\\s+(?:then\\s+)?([\\s\\S]+)|[,.:]\\s+([\\s\\S]+))`, "i").exec(text);
    if (go) return { kind: "prompt", projectId: id, text: (go[1] ?? go[2] ?? "").trim() };
    const inside = new RegExp(`${LEAD}(?:in|on|for)\\s+(?:${named}[,:]|the\\s+${escape(name)}\\s+project)\\s+([\\s\\S]+)$`, "i").exec(text);
    if (inside) return { ...agentOf(inside[1]!.trim(), agents), kind: "prompt", projectId: id };
  }
  const forAgent = agentOf(text, agents);
  if (forAgent.agentId) return { kind: "prompt", ...forAgent };

  // Speech recognition rarely spells a project the way its folder is spelled.
  const heard = new RegExp(`${LEAD}(?:switch|change|go|jump|move)\\s+to\\s+(?:the\\s+)?(project\\s+)?(.+?)(\\s+project)?[.!]?$`, "i").exec(text);
  if (heard && heard[2]!.split(/\s+/).length <= 5) {
    const id = closest(heard[2]!, projects);
    if (id) return { kind: "prompt", projectId: id, text: "" };
    if (heard[1] || heard[3]) return { kind: "unknown-project", name: heard[2]! };
  }
  return { kind: "prompt", text };
}

function longestFirst(items: Named[]) {
  return items.flatMap((i) => i.names.map((name) => ({ id: i.id, name }))).filter((i) => /[a-z0-9]/i.test(i.name)).sort((a, b) => b.name.length - a.name.length);
}

function agentOf(text: string, agents: Named[]): { agentId?: string; text: string } {
  for (const { id, name } of longestFirst(agents)) {
    const m = new RegExp(`${LEAD}(?:ask|tell|use|have|switch to)\\s+${escape(name)}\\b[\\s,.:!]*(?:(?:to|and)\\s+)?([\\s\\S]*)$`, "i").exec(text);
    if (m) return { agentId: id, text: m[1]!.trim() };
  }
  return { text };
}

/** The one project whose name sounds enough like what was heard, or null when none or several do. */
function closest(heard: string, projects: Named[]): string | null {
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const h = plain(heard);
  if (h.length < 4) return null;
  const scored = projects.map((p) => ({ id: p.id, score: Math.max(...p.names.map((n) => 1 - distance(h, plain(n)) / Math.max(h.length, plain(n).length, 1))) })).sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  return best && best.score >= 0.72 && best.score - (next?.score ?? 0) > 0.05 ? best.id : null;
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}
