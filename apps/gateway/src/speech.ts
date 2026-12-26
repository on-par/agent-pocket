import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "@agentpocket/agent-adapters";
import { AUDIO_RATE } from "@agentpocket/protocol";

export interface Speech {
  transcribe(pcm: Buffer): Promise<string>;
  /** 16 kHz mono signed 16-bit PCM. */
  synthesize(text: string): Promise<Buffer>;
}

/** Local speech: whisper.cpp in, macOS `say` out. Audio lives in a private folder that is removed afterwards. */
export class LocalSpeech implements Speech {
  readonly #model: string;
  readonly #voice: string | undefined;
  readonly #whisper: string;
  readonly #hint: string;
  constructor(opts: { model: string; voice?: string | undefined; whisper?: string; names?: string[] }) {
    this.#model = opts.model; this.#voice = opts.voice; this.#whisper = opts.whisper ?? "/opt/homebrew/bin/whisper-cli";
    // Names whisper should expect. It keeps only a short prompt.
    this.#hint = `AgentPocket. Claude Code, Codex, T3 Code, Hermes, git, TypeScript, pull request. ${(opts.names ?? []).slice(0, 24).join(", ")}`.slice(0, 600);
  }

  async transcribe(pcm: Buffer): Promise<string> {
    return inTemp(async (dir) => {
      const file = join(dir, "in.wav");
      await writeFile(file, wav(pcm));
      const r = await exec(this.#whisper, ["-m", this.#model, "-f", file, "-np", "-nt", "--prompt", this.#hint], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error("Speech recognition failed");
      return cleanTranscript(r.stdout);
    });
  }

  async synthesize(text: string): Promise<Buffer> {
    return inTemp(async (dir) => {
      const file = join(dir, "out.wav");
      const r = await exec("/usr/bin/say", [...(this.#voice ? ["-v", this.#voice] : []), "-o", file, `--data-format=LEI16@${AUDIO_RATE}`, "-f", "-"], { input: text, timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error("Speech synthesis failed");
      return wavData(await readFile(file));
    });
  }
}

async function inTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "agentpocket-"));
  try { return await work(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

export function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(AUDIO_RATE, 24); h.writeUInt32LE(AUDIO_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export function wavData(file: Buffer): Buffer {
  for (let at = 12; at + 8 <= file.length;) {
    const size = file.readUInt32LE(at + 4);
    if (file.toString("latin1", at, at + 4) === "data") return file.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  throw new Error("No audio in WAV file");
}

/** Whisper writes notes such as [BLANK_AUDIO] or (wind) when nobody speaks. */
export function cleanTranscript(text: string): string {
  return text.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}

/** The spoken part of a reply: its opening, without Markdown. */
export function spoken(text: string, max = 420): string {
  const plain = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*_`#>|]/g, "").trim();
  const first = (plain.split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ");
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  return stop > 80 ? cut.slice(0, stop + 1) : cut.slice(0, cut.lastIndexOf(" "));
}
