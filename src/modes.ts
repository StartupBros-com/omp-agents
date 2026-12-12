import { EscapeReader, latin1Encode, type Token } from "./escapes.ts";

/**
 * Tracks the terminal state a chat has asked for, by reading its output.
 *
 * A window that attaches later never saw those requests, so `replay()` gives
 * the bytes that put a window into the chat's state, and `reset()` the bytes
 * that put it back when the window leaves the chat.
 */

/** DEC private modes that are on in a fresh terminal. Every other mode is off. */
const DEFAULT_ON = new Set([7, 25]);
/** Modes never replayed into a window: synchronized output would freeze it until the chat ends the frame. */
const NO_REPLAY = new Set([2026]);
/** Alternate-screen modes, replayed first and reset last so the other modes apply to the right screen. */
const ALT_SCREEN = [1049, 1047, 47];

/** A query the chat sent to its terminal, which a window would normally answer. */
export interface Query {
  /** Cache key for the answer (see TerminalReplies). */
  key: string;
  raw: string;
  /** OSC queries are answered with the terminator they used. */
  terminator?: "\x07" | "\x1b\\";
  /** DECRQM queries carry the mode number. */
  mode?: number;
}

/**
 * What the chat last reported about its run over OSC 7501 (the Program Status Protocol, which omp
 * writes by default): working, waiting on the user, finished a turn the user has not seen, or failed.
 */
export interface ProgramStatus {
  state: "idle" | "working" | "blocked" | "done" | "error";
  /** For `blocked`: what it waits on, `permission` or `question`. */
  kind?: string;
  /** For `blocked` and `error`: one line saying what for, or why. */
  msg?: string;
}

const STATUS_STATES = new Set(["idle", "working", "blocked", "done", "error"]);
const utf8 = new TextDecoder();

/** Parses an OSC 7501 record body (`state=blocked:kind=question:app=omp:msg=<base64>`); undefined clears it. */
export function parseProgramStatus(body: string): ProgramStatus | undefined | null {
  const fields = new Map<string, string>();
  for (const pair of body.split(":")) {
    const eq = pair.indexOf("=");
    if (eq > 0) fields.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  // Sub-records carry an id; only the program's root record says how the whole run is doing.
  if (fields.get("id")) return null;
  const state = fields.get("state");
  if (state === "clear") return undefined;
  if (!state || !STATUS_STATES.has(state)) return null;
  const status: ProgramStatus = { state: state as ProgramStatus["state"] };
  const kind = fields.get("kind");
  if (kind) status.kind = kind;
  const msg = fields.get("msg");
  if (msg) {
    const text = Buffer.from(msg, "base64").toString("utf8").replace(/[\x00-\x1f\x7f]/g, " ").trim();
    if (text) status.msg = text.slice(0, 300);
  }
  return status;
}

export class ModeTracker {
  #reader = new EscapeReader();
  #modes = new Map<number, boolean>();
  /** kitty keyboard-mode stacks: the main and alternate screens each keep their own (kitty spec, "Progressive enhancement"). */
  #kittyMain: number[] = [];
  #kittyAlt: number[] = [];
  #modifyOtherKeys = 0;
  title = "";
  programStatus: ProgramStatus | undefined;

  /** Read chat output; returns the queries it contained. */
  feed(chunk: Uint8Array | string): Query[] {
    const queries: Query[] = [];
    for (const t of this.#reader.push(chunk)) {
      const q = this.#apply(t);
      if (q) queries.push(q);
    }
    return queries;
  }

  isSet(mode: number): boolean {
    return this.#modes.get(mode) ?? DEFAULT_ON.has(mode);
  }

  get kittyFlags(): number {
    return this.#kitty.at(-1) ?? 0;
  }

  get kittyDepth(): number {
    return this.#kitty.length;
  }

  get #onAltScreen(): boolean {
    return ALT_SCREEN.some(m => this.#modes.get(m));
  }

  /** The stack for whichever screen the chat is on now. */
  get #kitty(): number[] {
    return this.#onAltScreen ? this.#kittyAlt : this.#kittyMain;
  }

  #apply(t: Token): Query | undefined {
    if (t.type === "csi") return this.#csi(t);
    if (t.type === "osc") return this.#osc(t);
    if (t.type === "string" && t.kind === "_" && t.data.startsWith("G") && /(^|[,;])a=q/.test(t.data)) {
      return { key: "kitty-graphics", raw: t.raw };
    }
    if (t.type === "string" && t.kind === "P" && t.data.startsWith("+q")) return { key: `xtgettcap:${t.data.slice(2)}`, raw: t.raw };
    if (t.type === "esc" && t.data === "c") {
      // RIS: full reset.
      this.#modes.clear();
      this.#kittyMain = [];
      this.#kittyAlt = [];
      this.#modifyOtherKeys = 0;
    }
    return undefined;
  }

  #csi(t: Extract<Token, { type: "csi" }>): Query | undefined {
    const { prefix, params, intermediates, final } = t;
    if (prefix === "?" && (final === "h" || final === "l") && !intermediates) {
      for (const p of params.split(";")) {
        const n = Number.parseInt(p, 10);
        if (Number.isFinite(n)) this.#modes.set(n, final === "h");
      }
      return undefined;
    }
    if (final === "u" && !intermediates) {
      const stack = this.#kitty;
      if (prefix === ">") {
        stack.push(Number.parseInt(params || "0", 10) || 0);
        if (stack.length > 32) stack.shift();
        return undefined;
      }
      if (prefix === "<") {
        const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
        stack.splice(Math.max(0, stack.length - n));
        return undefined;
      }
      if (prefix === "=") {
        const [f, m] = params.split(";");
        const flags = Number.parseInt(f || "0", 10) || 0;
        const mode = Number.parseInt(m || "1", 10) || 1;
        const cur = this.kittyFlags;
        const next = mode === 2 ? cur | flags : mode === 3 ? cur & ~flags : flags;
        if (stack.length === 0) stack.push(next);
        else stack[stack.length - 1] = next;
        return undefined;
      }
      if (prefix === "?" && params === "") return { key: "kitty-keyboard", raw: t.raw };
    }
    if (prefix === ">" && final === "m" && !intermediates) {
      const [res, val] = params.split(";");
      if (res === "4") this.#modifyOtherKeys = Number.parseInt(val || "0", 10) || 0;
      return undefined;
    }
    if (final === "c" && !intermediates) {
      if (prefix === "" && (params === "" || params === "0")) return { key: "da1", raw: t.raw };
      if (prefix === ">" && (params === "" || params === "0")) return { key: "da2", raw: t.raw };
    }
    if (prefix === "?" && intermediates === "$" && final === "p") {
      const mode = Number.parseInt(params, 10);
      if (Number.isFinite(mode)) return { key: `decrqm:${mode}`, raw: t.raw, mode };
    }
    if (prefix === ">" && final === "q" && (params === "" || params === "0")) return { key: "xtversion", raw: t.raw };
    if (prefix === "" && final === "n" && params === "6") return { key: "cpr", raw: t.raw };
    if (prefix === "" && final === "t" && !intermediates && (params === "14" || params === "16" || params === "18")) {
      return { key: `xtwinops:${params}`, raw: t.raw };
    }
    return undefined;
  }

  #osc(t: Extract<Token, { type: "osc" }>): Query | undefined {
    const semi = t.data.indexOf(";");
    const code = semi === -1 ? t.data : t.data.slice(0, semi);
    const rest = semi === -1 ? "" : t.data.slice(semi + 1);
    if (code === "0" || code === "2") {
      // The reader works in latin1, one char per byte; titles are UTF-8.
      this.title = utf8.decode(latin1Encode(rest)).replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
      return undefined;
    }
    if (code === "7501" && !rest.startsWith("?")) {
      const status = parseProgramStatus(rest);
      if (status !== null) this.programStatus = status;
      return undefined;
    }
    if ((code === "10" || code === "11" || code === "12") && rest === "?") {
      return { key: `osc:${code}`, raw: t.raw, terminator: t.terminator };
    }
    return undefined;
  }

  /** Bytes that put a fresh window into the chat's terminal state. */
  replay(): string {
    // Each stack is pushed while its own screen is showing. An alternate-screen
    // stack the chat left behind is restored too, by a brief visit, so it is in
    // place if the chat goes back to that screen.
    let out = pushAll(this.#kittyMain);
    if (this.#onAltScreen) {
      for (const m of ALT_SCREEN) if (this.#modes.get(m)) out += `\x1b[?${m}h`;
      out += pushAll(this.#kittyAlt);
    } else if (this.#kittyAlt.length) {
      out += `\x1b[?1049h${pushAll(this.#kittyAlt)}\x1b[?1049l`;
    }
    for (const [mode, on] of this.#modes) {
      if (ALT_SCREEN.includes(mode) || NO_REPLAY.has(mode)) continue;
      if (on !== DEFAULT_ON.has(mode)) out += `\x1b[?${mode}${on ? "h" : "l"}`;
    }
    if (this.#modifyOtherKeys) out += `\x1b[>4;${this.#modifyOtherKeys}m`;
    if (this.title) out += `\x1b]2;${this.title}\x07`;
    return out;
  }

  /** Bytes that undo the chat's terminal state in a window it is leaving. */
  reset(): string {
    let out = "";
    if (this.#modes.get(2026)) out += "\x1b[?2026l";
    // Pop each stack on its own screen: the alternate one before leaving it,
    // the main one after; a left-behind alternate stack by a brief visit.
    if (this.#onAltScreen) out += popAll(this.#kittyAlt);
    if (this.#modifyOtherKeys) out += "\x1b[>4;0m";
    for (const [mode, on] of this.#modes) {
      if (ALT_SCREEN.includes(mode) || mode === 2026) continue;
      if (on !== DEFAULT_ON.has(mode)) out += `\x1b[?${mode}${DEFAULT_ON.has(mode) ? "h" : "l"}`;
    }
    for (const m of ALT_SCREEN) if (this.#modes.get(m)) out += `\x1b[?${m}l`;
    if (!this.#onAltScreen && this.#kittyAlt.length) out += `\x1b[?1049h${popAll(this.#kittyAlt)}\x1b[?1049l`;
    out += popAll(this.#kittyMain);
    return `${out}\x1b[0m`;
  }
}

function pushAll(stack: number[]): string {
  return stack.map(flags => `\x1b[>${flags}u`).join("");
}

function popAll(stack: number[]): string {
  return stack.length ? `\x1b[<${stack.length}u` : "";
}

/** Restores the common modes when the service could not say which were on. */
export const GENERIC_RESET =
  "\x1b[?2026l\x1b[<99u\x1b[>4;0m\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?9001l\x1b[?1l\x1b[?25h\x1b[0m";
