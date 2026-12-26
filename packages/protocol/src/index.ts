/**
 * AgentPocket device protocol, version 1. Shared by the gateway and the simulated device.
 * The firmware mirrors this file by hand in firmware/src/main.cpp.
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const AUDIO_RATE = 16_000;
export const MAX_AUDIO_SECONDS = 60;
export const MAX_AUDIO_BYTES = AUDIO_RATE * 2 * MAX_AUDIO_SECONDS;
export const MAX_JSON_BYTES = 8 * 1024;
export const MAX_FRAME_BYTES = 16 * 1024;
export const OTA_CHUNK_BYTES = 8 * 1024;

export const FrameKind = { MIC: 1, TTS: 2, OTA: 3 } as const;
export type FrameKind = (typeof FrameKind)[keyof typeof FrameKind];
export const FRAME_HEADER_BYTES = 12;

/** Header: 'A' 'P' version kind, stream (u32 LE), arg (u32 LE). arg = sequence for audio, byte offset for OTA. */
export function encodeFrame(kind: FrameKind, stream: number, arg: number, payload: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.byteLength);
  out[0] = 0x41;
  out[1] = 0x50;
  out[2] = PROTOCOL_VERSION;
  out[3] = kind;
  out.writeUInt32LE(stream >>> 0, 4);
  out.writeUInt32LE(arg >>> 0, 8);
  out.set(payload, FRAME_HEADER_BYTES);
  return out;
}

export interface Frame { kind: number; stream: number; arg: number; payload: Buffer }

export function decodeFrame(data: Buffer): Frame | null {
  if (data.length < FRAME_HEADER_BYTES || data.length > MAX_FRAME_BYTES) return null;
  if (data[0] !== 0x41 || data[1] !== 0x50 || data[2] !== PROTOCOL_VERSION) return null;
  return { kind: data[3]!, stream: data.readUInt32LE(4), arg: data.readUInt32LE(8), payload: data.subarray(FRAME_HEADER_BYTES) };
}

/** Strings covered by ECDSA P-256 / SHA-256 signatures. Domain-separated so one can never stand in for another. */
export const signing = {
  auth: (deviceId: string, nonce: string) => `agentpocket-auth|v1|${deviceId}|${nonce}`,
  pair: (code: string, nonce: string, publicKey: string) => `agentpocket-pair|v1|${code}|${nonce}|${publicKey}`,
  approval: (deviceId: string, approvalId: string, nonce: string, decision: "approve" | "deny") =>
    `agentpocket-approval|v1|${deviceId}|${approvalId}|${nonce}|${decision}`,
  rotate: (deviceId: string, nonce: string, publicKey: string) => `agentpocket-rotate|v1|${deviceId}|${nonce}|${publicKey}`,
  ota: (hw: string, version: string, size: number, sha256: string) => `agentpocket-ota|v1|${hw}|${version}|${size}|${sha256}`,
};

const id = z.string().min(1).max(80).regex(/^[A-Za-z0-9_.:-]+$/);
const sig = z.string().min(16).max(200).regex(/^[A-Za-z0-9+/=]+$/);
/** Uncompressed P-256 point, lowercase hex. */
const publicKey = z.string().regex(/^04[0-9a-f]{128}$/);
const fw = z.string().max(32).regex(/^[0-9A-Za-z.+-]*$/).default("");
const stream = z.number().int().min(0).max(0xffffffff);

export const ListKind = z.enum(["agents", "projects", "sessions", "tasks", "approvals", "notifications"]);

export const DeviceMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pair"), v: z.literal(PROTOCOL_VERSION), code: z.string().regex(/^\d{8}$/), publicKey, sig, name: z.string().min(1).max(40), hw: id, fw }),
  z.object({ type: z.literal("auth"), v: z.literal(PROTOCOL_VERSION), deviceId: id, sig, fw }),
  z.object({ type: z.literal("audio.start"), stream }),
  z.object({ type: z.literal("audio.end"), stream }),
  z.object({ type: z.literal("audio.cancel"), stream }),
  z.object({ type: z.literal("speech.stop") }),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(4000) }),
  z.object({ type: z.literal("select"), agentId: id.nullish(), projectId: id.nullish(), sessionId: id.nullish(), newSession: z.boolean().optional(), step: z.union([z.literal(1), z.literal(-1)]).optional() }),
  z.object({ type: z.literal("list"), what: ListKind }),
  z.object({ type: z.literal("task.get"), id }),
  z.object({ type: z.literal("task.cancel"), id }),
  z.object({ type: z.literal("approval.decide"), id, decision: z.enum(["approve", "deny"]), sig }),
  z.object({ type: z.literal("notification.ack"), ids: z.array(id).max(50) }),
  z.object({ type: z.literal("status"), battery: z.number().min(-1).max(100), charging: z.boolean(), rssi: z.number(), heap: z.number().optional() }),
  z.object({ type: z.literal("prefs"), announce: z.boolean().optional(), speak: z.boolean().optional() }),
  z.object({ type: z.literal("key.rotate"), publicKey, sig, newSig: sig }),
  z.object({ type: z.literal("ota.check") }),
  z.object({ type: z.literal("ota.read"), version: id, offset: z.number().int().min(0) }),
  z.object({ type: z.literal("ping") }),
]);
export type DeviceMessage = z.infer<typeof DeviceMessage>;

export type DeviceState =
  | "ready" | "listening" | "transcribing" | "routing" | "processing"
  | "speaking" | "awaiting_approval" | "completed" | "error";

export interface ListItem { id: string; title: string; subtitle?: string; badge?: string; enabled?: boolean; selected?: boolean }

export interface Selection { mode: "auto" | "manual"; agentId: string | null; agentName: string; projectId: string | null; projectName: string; sessionId: string | null; sessionTitle: string }

export interface TaskView {
  id: string; title: string; agent: string; project: string; status: string; progress: string;
  startedAt: number; endedAt: number | null; text: string;
}

export interface ApprovalView {
  id: string; taskId: string; agent: string; project: string; title: string; detail: string;
  /** True when detail does not hold the whole action. Such approvals can only be granted from the dashboard. */
  truncated: boolean; nonce: string; expiresAt: number;
}

export type GatewayMessage =
  | { type: "challenge"; v: number; nonce: string; time: number }
  | { type: "paired"; deviceId: string }
  | { type: "welcome"; deviceId: string; name: string; time: number; selection: Selection; counts: Counts; prefs: { announce: boolean; speak: boolean } }
  | { type: "state"; state: DeviceState; detail?: string; taskId?: string }
  | { type: "transcript"; text: string }
  | { type: "reply"; text: string; taskId?: string; final: boolean }
  /** Opens the text screen, which otherwise stays out of the way, or closes it. */
  | { type: "show"; text: string }
  | { type: "hide" }
  | { type: "selection"; selection: Selection }
  | { type: "list"; what: z.infer<typeof ListKind>; items: ListItem[] }
  | { type: "task"; task: TaskView }
  | { type: "progress"; taskId: string; text: string }
  | { type: "approval"; approval: ApprovalView }
  | { type: "approval.closed"; id: string; result: string }
  | { type: "notification"; id: string; kind: string; title: string; body: string; taskId?: string }
  | { type: "counts"; counts: Counts }
  | { type: "tts.start"; stream: number; rate: number; bytes: number }
  | { type: "tts.end"; stream: number }
  | { type: "key.rotated" }
  | { type: "ota"; version: string | null; size?: number; sha256?: string; sig?: string }
  | { type: "error"; code: string; message: string }
  | { type: "pong"; time: number };

export interface Counts { running: number; approvals: number; unread: number }
