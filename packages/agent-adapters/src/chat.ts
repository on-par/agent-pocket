import { CancelledError, type AgentAdapter, type Availability, type RunHost, type RunRequest, type RunResult } from "./types.ts";

const SYSTEM = "You answer questions spoken into a small handheld device. Reply in one to three short sentences that sound natural read aloud. You have no tools and cannot act on the user's computer; say so if asked to.";
const CHAT = { sessions: true, streaming: true, cancel: true, approvals: "not-needed", nativeSessions: false, reattach: false } as const;

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let i; (i = buffer.indexOf("\n")) >= 0;) { yield buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1); }
  }
  if (buffer.trim()) yield buffer.trim();
}

export class OllamaAdapter implements AgentAdapter {
  readonly id = "ollama";
  readonly name = "Ollama";
  readonly aliases = ["ollama", "olama", "oh llama", "local model"];
  readonly kind = "chat" as const;
  readonly cost = "local" as const;
  readonly capabilities = CHAT;
  readonly #url: string;
  readonly #model: string | undefined;

  constructor(opts: { url?: string; model?: string } = {}) { this.#url = opts.url ?? "http://127.0.0.1:11434"; this.#model = opts.model; }

  async #models(): Promise<string[]> {
    const r = await fetch(`${this.#url}/api/tags`, { signal: AbortSignal.timeout(3000) });
    return ((await r.json()) as { models: { name: string }[] }).models.map((m) => m.name);
  }

  async probe(): Promise<Availability> {
    try {
      const models = await this.#models();
      if (this.#model && !models.includes(this.#model)) return { available: false, detail: `Model ${this.#model} is not installed` };
      return models.length ? { available: true, detail: `Model ${this.#model ?? models[0]}` } : { available: false, detail: "No models installed" };
    } catch { return { available: false, detail: "Server is not running" }; }
  }

  async run(req: RunRequest, host: RunHost): Promise<RunResult> {
    try {
      const r = await fetch(`${this.#url}/api/chat`, {
        method: "POST", signal: req.signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.#model ?? (await this.#models())[0], stream: true,
          messages: [{ role: "system", content: SYSTEM }, ...req.history.map((m) => ({ role: m.role, content: m.text })), { role: "user", content: req.prompt }],
        }),
      });
      if (!r.ok || !r.body) throw new Error(`Ollama answered ${r.status}`);
      let text = "";
      for await (const line of lines(r.body)) {
        if (!line) continue;
        const part = JSON.parse(line) as { message?: { content: string }; error?: string };
        if (part.error) throw new Error(part.error);
        if (part.message?.content) { text += part.message.content; host.onText(part.message.content); }
      }
      return { text };
    } catch (e) { if (req.signal.aborted) throw new CancelledError(); throw e; }
  }
}

/** The metered OpenAI API. Unrelated to ChatGPT conversations, and off unless the user turns it on. */
export class OpenAIAdapter implements AgentAdapter {
  readonly id = "openai";
  readonly name = "OpenAI API";
  readonly aliases = ["openai api", "open ai api", "openai", "open ai"];
  readonly kind = "chat" as const;
  readonly cost = "metered" as const;
  readonly capabilities = CHAT;
  readonly #opts: { enabled: boolean; apiKey: string | null; model: string | null; url?: string };

  constructor(opts: { enabled: boolean; apiKey: string | null; model: string | null; url?: string }) { this.#opts = opts; }

  async probe(): Promise<Availability> {
    const { enabled, apiKey, model } = this.#opts;
    if (!enabled) return { available: false, detail: "Off: this API bills per use" };
    if (!apiKey || !model) return { available: false, detail: "Needs an API key and a model" };
    return { available: true, detail: `Model ${model}, billed per use` };
  }

  async run(req: RunRequest, host: RunHost): Promise<RunResult> {
    try {
      const r = await fetch(`${this.#opts.url ?? "https://api.openai.com"}/v1/responses`, {
        method: "POST", signal: req.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${this.#opts.apiKey}` },
        body: JSON.stringify({
          model: this.#opts.model, instructions: SYSTEM, stream: true, store: false, max_output_tokens: 1500,
          input: [...req.history.map((m) => ({ role: m.role, content: m.text })), { role: "user", content: req.prompt }],
        }),
      });
      if (!r.ok || !r.body) throw new Error(`OpenAI API answered ${r.status}`);
      let text = "";
      for await (const line of lines(r.body)) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const event = JSON.parse(line.slice(6)) as { type: string; delta?: string };
        if (event.type === "response.output_text.delta" && event.delta) { text += event.delta; host.onText(event.delta); }
        if (event.type === "response.failed" || event.type === "error") throw new Error("OpenAI API reported a failure");
      }
      return { text };
    } catch (e) { if (req.signal.aborted) throw new CancelledError(); throw e; }
  }
}
