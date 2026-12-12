import { EscapeReader, latin1Decode, latin1Encode, type Token } from "./escapes.ts";
import type { ModeTracker, Query } from "./modes.ts";

/**
 * What the user's real terminal answered to capability queries.
 *
 * A chat started while no window is attached still asks its terminal what it
 * supports. The service answers from these saved replies, so the chat turns
 * on the same features it would in the user's terminal, and stays silent
 * where the terminal would.
 */
export type TerminalReplies = Record<string, string>;

/** Queries the client sends to its own terminal. DA1 goes last: every terminal answers it, so its reply means the others are in. */
export const PROBE_MODES = [2026, 2048, 2031, 2004, 2027, 1004, 1007, 1010, 1011, 9001];
export const PROBE_QUERIES =
  `\x1b[?u` +
  PROBE_MODES.map(m => `\x1b[?${m}$p`).join("") +
  `\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b[16t\x1b[>q\x1b[>c\x1b[c`;

/** Key a terminal reply under the query it answers; undefined when it is not a reply we keep. */
export function replyKey(t: Token): string | undefined {
  if (t.type === "csi") {
    if (t.final === "c" && t.prefix === "?") return "da1";
    if (t.final === "c" && t.prefix === ">") return "da2";
    if (t.final === "u" && t.prefix === "?") return "kitty-keyboard";
    if (t.final === "y" && t.prefix === "?" && t.intermediates === "$") {
      const mode = Number.parseInt(t.params.split(";")[0] ?? "", 10);
      return Number.isFinite(mode) ? `decrqm:${mode}` : undefined;
    }
    if (t.final === "t" && t.prefix === "" && t.params.startsWith("6;")) return "xtwinops:16";
    return undefined;
  }
  if (t.type === "osc") {
    const code = t.data.split(";")[0];
    if (code === "10" || code === "11" || code === "12") return `osc:${code}`;
    return undefined;
  }
  if (t.type === "string" && t.kind === "P" && t.data.startsWith(">|")) return "xtversion";
  return undefined;
}

/**
 * Collects replies from a stream of terminal input; `done` turns true when the
 * DA1 reply arrives. Keys the user typed meanwhile are kept, not lost: `leftover()`.
 */
export class ReplyCollector {
  #reader = new EscapeReader();
  #raw = "";
  #consumed: string[] = [];
  replies: TerminalReplies = {};
  done = false;

  push(chunk: Uint8Array): void {
    this.#raw += latin1Decode(chunk);
    for (const t of this.#reader.push(chunk)) {
      const key = replyKey(t);
      if (!key) continue;
      // OSC replies are stored as their body so they can be resent with either terminator.
      this.replies[key] = t.type === "osc" ? t.data : t.raw;
      this.#consumed.push(t.raw);
      if (key === "da1") this.done = true;
    }
  }

  /** Everything received that was not a reply, in order: what the user typed during the probe. */
  leftover(): Uint8Array {
    let rest = this.#raw;
    for (const raw of this.#consumed) {
      const at = rest.indexOf(raw);
      if (at !== -1) rest = rest.slice(0, at) + rest.slice(at + raw.length);
    }
    return latin1Encode(rest);
  }
}

/** The answer a terminal like the user's would give, or undefined to stay silent. */
export function answerQuery(q: Query, replies: TerminalReplies, chat: ModeTracker, cols: number, rows: number): string | undefined {
  const cached = replies[q.key];
  switch (true) {
    case q.key === "da1" || q.key === "da2" || q.key === "xtversion" || q.key === "xtwinops:16":
      return cached;
    case q.key === "kitty-keyboard":
      return cached === undefined ? undefined : `\x1b[?${chat.kittyFlags}u`;
    case q.key.startsWith("decrqm:"): {
      if (cached === undefined || q.mode === undefined) return undefined;
      const state = Number.parseInt(cached.split(";")[1] ?? "0", 10);
      // Recognised, changeable modes report the chat's own state; unknown or permanent ones report what the terminal said.
      if (state === 1 || state === 2) return `\x1b[?${q.mode};${chat.isSet(q.mode) ? 1 : 2}$y`;
      return cached;
    }
    case q.key.startsWith("osc:"):
      return cached === undefined ? undefined : `\x1b]${cached}${q.terminator ?? "\x1b\\"}`;
    case q.key === "xtwinops:18":
      return `\x1b[8;${rows};${cols}t`;
    case q.key === "xtwinops:14": {
      const cell = replies["xtwinops:16"]?.match(/\x1b\[6;(\d+);(\d+)t/);
      if (!cell) return undefined;
      return `\x1b[4;${Number(cell[1]) * rows};${Number(cell[2]) * cols}t`;
    }
    default:
      return undefined;
  }
}
