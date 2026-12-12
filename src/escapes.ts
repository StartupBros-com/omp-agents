/**
 * A streaming reader for terminal escape sequences.
 *
 * Feed it bytes in chunks of any size; it reports each complete control
 * sequence once, however the bytes were split. Plain text is skipped.
 * Used on chat output (to track modes and spot queries) and on terminal
 * replies (to read what the user's terminal supports).
 */

export type Token =
  /** `ESC [` ... final. `prefix` is a leading private marker (`?`, `>`, `<`, `=`), `params` the rest before any intermediates. */
  | { type: "csi"; prefix: string; params: string; intermediates: string; final: string; raw: string }
  | { type: "osc"; data: string; terminator: "\x07" | "\x1b\\"; raw: string }
  /** DCS, APC, PM and SOS strings. `kind` is the introducer: P, _, ^ or X. */
  | { type: "string"; kind: "P" | "_" | "^" | "X"; data: string; raw: string }
  /** Any other `ESC` + byte(s), such as `ESC 7` or `ESC ( B`. */
  | { type: "esc"; data: string; raw: string };

const ESC = 0x1b;
const BEL = 0x07;
/** Strings longer than this are still tracked to their end but their content is dropped. */
const MAX_STRING = 64 * 1024;
const MAX_CSI = 256;

type State = "ground" | "esc" | "escInter" | "csi" | "osc" | "oscEsc" | "str" | "strEsc";

/**
 * One char per byte, both ways. Not TextDecoder("latin1"): the web standard maps that label to
 * windows-1252, which turns bytes 0x80-0x9F into other characters, so UTF-8 text would not survive
 * the round trip through latin1Encode.
 */
const latin1 = { decode: (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1") };

export class EscapeReader {
  #state: State = "ground";
  #buf: number[] = [];
  #kind: "P" | "_" | "^" | "X" = "P";
  #overflow = false;

  /** True while a sequence has started but not finished. */
  get pending(): boolean {
    return this.#state !== "ground";
  }

  /** Drop any half-read sequence. */
  reset(): void {
    this.#state = "ground";
    this.#buf = [];
    this.#overflow = false;
  }

  push(chunk: Uint8Array | string): Token[] {
    const bytes = typeof chunk === "string" ? latin1Encode(chunk) : chunk;
    const out: Token[] = [];
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      switch (this.#state) {
        case "ground":
          if (b === ESC) this.#start("esc", b);
          else if (b === 0x9b) {
            // 8-bit CSI
            this.#buf = [ESC, 0x5b];
            this.#state = "csi";
          }
          break;
        case "esc":
          this.#buf.push(b);
          if (b === 0x5b) this.#state = "csi";
          else if (b === 0x5d) this.#state = "osc";
          else if (b === 0x50 || b === 0x5f || b === 0x5e || b === 0x58) {
            this.#kind = String.fromCharCode(b) as "P" | "_" | "^" | "X";
            this.#state = "str";
          } else if (b === ESC) {
            // ESC ESC: the first was a lone escape; restart on the second.
            this.#start("esc", b);
          } else if (b >= 0x20 && b <= 0x2f) this.#state = "escInter";
          else {
            out.push({ type: "esc", data: latin1.decode(new Uint8Array(this.#buf.slice(1))), raw: this.#raw() });
            this.#done();
          }
          break;
        case "escInter":
          this.#buf.push(b);
          if (b >= 0x30 && b <= 0x7e) {
            out.push({ type: "esc", data: latin1.decode(new Uint8Array(this.#buf.slice(1))), raw: this.#raw() });
            this.#done();
          } else if (!(b >= 0x20 && b <= 0x2f)) this.#done();
          break;
        case "csi":
          if (b === ESC) {
            this.#start("esc", b);
            break;
          }
          this.#buf.push(b);
          if (b >= 0x40 && b <= 0x7e) {
            out.push(this.#csiToken());
            this.#done();
          } else if (this.#buf.length > MAX_CSI || b < 0x20) this.#done();
          break;
        case "osc":
          if (b === BEL) {
            out.push(this.#oscToken("\x07"));
            this.#done();
          } else if (b === ESC) this.#state = "oscEsc";
          else this.#collect(b);
          break;
        case "oscEsc":
          if (b === 0x5c) {
            out.push(this.#oscToken("\x1b\\"));
            this.#done();
          } else {
            // ESC that is not ST ends the OSC and begins a new sequence; reread this byte after it.
            this.#start("esc", ESC);
            i--;
          }
          break;
        case "str":
          if (b === ESC) this.#state = "strEsc";
          else if (b === 0x9c) {
            out.push(this.#strToken());
            this.#done();
          } else this.#collect(b);
          break;
        case "strEsc":
          if (b === 0x5c) {
            out.push(this.#strToken());
            this.#done();
          } else {
            this.#start("esc", ESC);
            i--;
          }
          break;
      }
    }
    return out;
  }

  #start(state: State, b: number): void {
    this.#state = state;
    this.#buf = [b];
    this.#overflow = false;
  }

  #done(): void {
    this.#state = "ground";
    this.#buf = [];
    this.#overflow = false;
  }

  #collect(b: number): void {
    if (this.#buf.length < MAX_STRING) this.#buf.push(b);
    else this.#overflow = true;
  }

  #raw(): string {
    return latin1.decode(new Uint8Array(this.#buf));
  }

  #csiToken(): Token {
    const body = this.#buf.slice(2); // after ESC [
    const final = String.fromCharCode(body[body.length - 1]!);
    let j = 0;
    let prefix = "";
    if (body.length > 1 && body[0]! >= 0x3c && body[0]! <= 0x3f) {
      prefix = String.fromCharCode(body[0]!);
      j = 1;
    }
    let params = "";
    let intermediates = "";
    for (; j < body.length - 1; j++) {
      const c = body[j]!;
      if (c >= 0x20 && c <= 0x2f) intermediates += String.fromCharCode(c);
      else params += String.fromCharCode(c);
    }
    return { type: "csi", prefix, params, intermediates, final, raw: this.#raw() };
  }

  #oscToken(terminator: "\x07" | "\x1b\\"): Token {
    const data = this.#overflow ? "" : latin1.decode(new Uint8Array(this.#buf.slice(2)));
    const raw = this.#overflow ? "" : this.#raw() + terminator;
    return { type: "osc", data, terminator, raw };
  }

  #strToken(): Token {
    const data = this.#overflow ? "" : latin1.decode(new Uint8Array(this.#buf.slice(2)));
    const raw = this.#overflow ? "" : `${this.#raw()}\x1b\\`;
    return { type: "string", kind: this.#kind, data, raw };
  }
}

export function latin1Encode(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

export function latin1Decode(b: Uint8Array): string {
  return latin1.decode(b);
}
