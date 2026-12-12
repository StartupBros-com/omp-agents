/**
 * Messages between the list or attach client and the service, over one Unix socket.
 *
 * Every frame is: 1 byte kind, 4 bytes big-endian payload length, payload.
 * Kind `J` carries one JSON message; kind `D` carries raw terminal bytes
 * (chat output to the client, keystrokes to the chat) on an attached connection.
 */

export const PROTOCOL_VERSION = 1;

const KIND_JSON = 0x4a; // "J"
const KIND_DATA = 0x44; // "D"
const HEADER = 5;
/** Refuse frames above this size: a corrupt length must not make us buffer forever. */
const MAX_FRAME = 16 * 1024 * 1024;

export type Frame = { kind: "json"; msg: unknown } | { kind: "data"; bytes: Uint8Array };

function frame(kind: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER + payload.length);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, HEADER);
  return out;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeJson(msg: unknown): Uint8Array {
  return frame(KIND_JSON, encoder.encode(JSON.stringify(msg)));
}

export function encodeData(bytes: Uint8Array): Uint8Array {
  return frame(KIND_DATA, bytes);
}

/** Reassembles frames from a byte stream that may split or join them arbitrarily. */
export class FrameDecoder {
  #buf = new Uint8Array(0);

  push(chunk: Uint8Array): Frame[] {
    if (this.#buf.length === 0) this.#buf = chunk.slice();
    else {
      const joined = new Uint8Array(this.#buf.length + chunk.length);
      joined.set(this.#buf);
      joined.set(chunk, this.#buf.length);
      this.#buf = joined;
    }
    const frames: Frame[] = [];
    let off = 0;
    while (this.#buf.length - off >= HEADER) {
      const kind = this.#buf[off];
      const len = new DataView(this.#buf.buffer, this.#buf.byteOffset + off + 1, 4).getUint32(0);
      if (len > MAX_FRAME) throw new Error(`frame of ${len} bytes is over the ${MAX_FRAME}-byte limit`);
      if (this.#buf.length - off - HEADER < len) break;
      const payload = this.#buf.slice(off + HEADER, off + HEADER + len);
      off += HEADER + len;
      if (kind === KIND_JSON) frames.push({ kind: "json", msg: JSON.parse(decoder.decode(payload)) });
      else if (kind === KIND_DATA) frames.push({ kind: "data", bytes: payload });
      else throw new Error(`unknown frame kind ${kind}`);
    }
    this.#buf = off === 0 ? this.#buf : this.#buf.slice(off);
    return frames;
  }
}

/** What the list shows for one chat. */
export interface SessionInfo {
  id: string;
  /** Short label: the folder name, numbered when repeated. */
  name: string;
  /** The terminal title the chat last set (omp puts the conversation's title there). */
  title: string;
  cwd: string;
  argv: string[];
  pid: number;
  createdAt: number;
  state: "running" | "exited";
  exitCode: number | null;
  /**
   * How the run is doing. From the chat's own OSC 7501 reports when it sends them (omp does):
   * `blocked` means it waits on the user, `done` that it finished a turn nobody has looked at yet.
   * A chat that sends none is `working` while it drew output in the last moments, else `idle`.
   */
  activity: "working" | "idle" | "blocked" | "done" | "error";
  /** For `blocked` and `error`: what it waits on or why it failed, as the chat put it. */
  detail?: string;
  /** For `blocked`: `permission` (an approval) or `question` (an answer). */
  blockedOn?: string;
  lastOutputAt: number;
  attached: boolean;
}

export type Request =
  | { id: number; op: "hello"; version: number }
  | { id: number; op: "list" }
  | { id: number; op: "watch" }
  | {
      id: number;
      op: "new";
      cwd: string;
      /** Overrides the configured chat command. */
      argv?: string[];
      /** First message, passed to the chat command as its last argument. */
      prompt?: string;
      name?: string;
      cols?: number;
      rows?: number;
      /** The environment of the window that asked, so the chat runs as if started there. */
      env?: Record<string, string>;
    }
  | { id: number; op: "kill"; session: string }
  | { id: number; op: "attach"; session: string; cols: number; rows: number }
  | { id: number; op: "terminal-replies"; replies: Record<string, string> }
  | { id: number; op: "shutdown" };

/** Sent by an attached client, outside the request/response flow. */
export type ClientEvent = { ev: "resize"; cols: number; rows: number } | { ev: "detach" };

export type Response = { id: number; ok: true; result?: unknown } | { id: number; ok: false; error: string };

export type ServerEvent =
  | { ev: "sessions"; sessions: SessionInfo[] }
  /** The attached chat ended or another window took it; `reset` restores the window's terminal modes. */
  | { ev: "detached"; reason: "exited" | "stolen" | "requested"; reset: string };
