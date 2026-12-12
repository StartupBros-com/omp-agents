/**
 * Spots omp-agents' own keys in a window's input before it reaches a chat.
 *
 * A terminal can send the same key in several encodings, depending on which
 * keyboard modes the chat switched on: legacy (`ESC 0` for Alt+0), kitty
 * (`CSI 48;3u`), xterm modifyOtherKeys (`CSI 27;3;48~`) and Windows'
 * win32-input-mode (`CSI 48;11;48;1;2;1_`). All of them are recognised;
 * everything else passes through byte for byte, in order.
 */

export type Action = { kind: "leave" } | { kind: "jump"; index: number };

export type InputPiece = { kind: "bytes"; bytes: Uint8Array } | { kind: "action"; action: Action };

/** Which keys belong to omp-agents. */
export interface KeyMap {
  /** Alt+0 leaves the chat; Alt+1..9 jumps to chat N. */
  altDigits: boolean;
  /** Extra leave keys given as control characters, e.g. 0x1c for Ctrl+\. */
  leaveControls: number[];
}

export const DEFAULT_KEYMAP: KeyMap = { altDigits: true, leaveControls: [0x1c] };

const ESC = 0x1b;
/** How long a lone ESC (or an unfinished sequence) waits for the rest before it is passed on. */
export const ESC_WAIT_MS = 25;
const MAX_SEQ = 64;

/** Modifier bits shared by kitty and modifyOtherKeys: value = 1 + bits. */
const MOD_SHIFT = 1;
const MOD_ALT = 2;
const MOD_CTRL = 4;
/** kitty also reports Caps Lock (64) and Num Lock (128) in the modifier field; neither changes which shortcut was pressed. */
const KITTY_LOCKS = 64 | 128;

function digitAction(digit: number): Action {
  return digit === 0 ? { kind: "leave" } : { kind: "jump", index: digit };
}

/** Control character a Ctrl+key produces, e.g. Ctrl+\ -> 0x1c. */
function ctrlByte(codepoint: number): number | undefined {
  if (codepoint >= 0x40 && codepoint <= 0x5f) return codepoint - 0x40;
  if (codepoint >= 0x61 && codepoint <= 0x7a) return codepoint - 0x60;
  return undefined;
}

export class KeyParser {
  #map: KeyMap;
  #pending: number[] = [];

  constructor(map: KeyMap = DEFAULT_KEYMAP) {
    this.#map = map;
  }

  /** True when bytes are held back waiting to see if they complete a key. Call `flush()` after ESC_WAIT_MS. */
  get pending(): boolean {
    return this.#pending.length > 0;
  }

  /** Pass on whatever is held back as plain bytes. */
  flush(): InputPiece[] {
    if (!this.#pending.length) return [];
    const bytes = new Uint8Array(this.#pending);
    this.#pending = [];
    return [{ kind: "bytes", bytes }];
  }

  push(chunk: Uint8Array): InputPiece[] {
    const data = this.#pending.length ? new Uint8Array([...this.#pending, ...chunk]) : chunk;
    this.#pending = [];
    const out: InputPiece[] = [];
    let plainStart = 0;
    const emitPlain = (end: number) => {
      if (end > plainStart) out.push({ kind: "bytes", bytes: data.slice(plainStart, end) });
    };
    let i = 0;
    while (i < data.length) {
      const b = data[i]!;
      if (this.#map.leaveControls.includes(b)) {
        emitPlain(i);
        out.push({ kind: "action", action: { kind: "leave" } });
        i += 1;
        plainStart = i;
        continue;
      }
      if (b !== ESC) {
        i += 1;
        continue;
      }
      // An escape: find where its sequence ends, or hold it back if it may be unfinished.
      const end = sequenceEnd(data, i);
      if (end === -1) {
        emitPlain(i);
        this.#pending = Array.from(data.slice(i));
        return out;
      }
      const action = this.#match(data.subarray(i, end));
      if (action !== undefined) {
        emitPlain(i);
        if (action !== null) out.push({ kind: "action", action });
        plainStart = end;
      }
      i = end;
    }
    emitPlain(data.length);
    return out;
  }

  /** The action a whole sequence encodes; null to swallow it silently; undefined to pass it on. */
  #match(seq: Uint8Array): Action | null | undefined {
    // Legacy Alt+digit: ESC followed by the digit.
    if (seq.length === 2) {
      const c = seq[1]!;
      if (this.#map.altDigits && c >= 0x30 && c <= 0x39) return digitAction(c - 0x30);
      return undefined;
    }
    if (seq[1] !== 0x5b) return undefined;
    const final = seq[seq.length - 1]!;
    const body = String.fromCharCode(...seq.subarray(2, seq.length - 1));
    if (!/^[0-9;:]*$/.test(body)) return undefined;
    const fields = body.split(";");
    if (final === 0x75) return this.#kitty(fields); // u
    if (final === 0x7e && fields[0] === "27") return this.#modifyOtherKeys(fields); // ~
    if (final === 0x5f) return this.#win32(fields); // _
    return undefined;
  }

  #keyFor(codepoint: number, mods: number): Action | undefined {
    const onlyAlt = (mods & ~MOD_SHIFT) === MOD_ALT;
    if (this.#map.altDigits && onlyAlt && codepoint >= 0x30 && codepoint <= 0x39) return digitAction(codepoint - 0x30);
    if ((mods & ~MOD_SHIFT) === MOD_CTRL) {
      const c = ctrlByte(codepoint);
      if (c !== undefined && this.#map.leaveControls.includes(c)) return { kind: "leave" };
    }
    return undefined;
  }

  /** kitty: CSI code[:shifted[:base]] ; mods[:event] [; text] u */
  #kitty(fields: string[]): Action | null | undefined {
    const code = Number.parseInt((fields[0] ?? "").split(":")[0] ?? "", 10);
    const [modStr, eventStr] = (fields[1] ?? "1").split(":");
    const mods = ((Number.parseInt(modStr || "1", 10) || 1) - 1) & ~KITTY_LOCKS;
    const event = Number.parseInt(eventStr || "1", 10) || 1;
    if (!Number.isFinite(code)) return undefined;
    const action = this.#keyFor(code, mods);
    if (!action) return undefined;
    // Act on the press; swallow repeats and releases of our keys so the chat never sees half a key.
    return event === 1 ? action : null;
  }

  /** xterm modifyOtherKeys: CSI 27 ; mods ; code ~ */
  #modifyOtherKeys(fields: string[]): Action | undefined {
    const mods = (Number.parseInt(fields[1] ?? "1", 10) || 1) - 1;
    const code = Number.parseInt(fields[2] ?? "", 10);
    if (!Number.isFinite(code)) return undefined;
    return this.#keyFor(code, mods);
  }

  /** win32-input-mode: CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _ */
  #win32(fields: string[]): Action | null | undefined {
    if (fields.length < 4) return undefined;
    const vk = Number.parseInt(fields[0] || "0", 10) || 0;
    const uc = Number.parseInt(fields[2] || "0", 10) || 0;
    const down = (Number.parseInt(fields[3] || "0", 10) || 0) === 1;
    const cs = Number.parseInt(fields[4] || "0", 10) || 0;
    const alt = (cs & 0x3) !== 0;
    const ctrl = (cs & 0xc) !== 0;
    let action: Action | undefined;
    if (this.#map.altDigits && alt && !ctrl && vk >= 0x30 && vk <= 0x39) action = digitAction(vk - 0x30);
    else if (ctrl && !alt && uc !== 0 && this.#map.leaveControls.includes(uc)) action = { kind: "leave" };
    else if (ctrl && !alt && vk === 0xdc && this.#map.leaveControls.includes(0x1c)) action = { kind: "leave" };
    if (!action) return undefined;
    return down ? action : null;
  }
}

/**
 * Index just past the escape sequence starting at `i`, or -1 when the data
 * ends before the sequence does (the caller holds it back).
 */
function sequenceEnd(data: Uint8Array, i: number): number {
  if (i + 1 >= data.length) return -1;
  const next = data[i + 1]!;
  if (next === 0x5b) {
    for (let j = i + 2; j < data.length; j++) {
      const c = data[j]!;
      if (c >= 0x40 && c <= 0x7e) return j + 1;
      // Parameters and intermediates are 0x20-0x3f; anything else means a malformed sequence that ends here.
      if (c < 0x20 || c > 0x3f || j - i > MAX_SEQ) return j;
    }
    return -1;
  }
  if (next === 0x4f) {
    // SS3: ESC O x
    return i + 2 < data.length ? i + 3 : -1;
  }
  if (next === 0x5d || next === 0x50 || next === 0x5f || next === 0x5e || next === 0x58) {
    // String sequences (terminal replies such as OSC 11). Find BEL or ST.
    for (let j = i + 2; j < data.length; j++) {
      if (data[j] === 0x07) return j + 1;
      if (data[j] === ESC && data[j + 1] === 0x5c) return j + 2;
      if (data[j] === ESC && j + 1 >= data.length) return -1;
    }
    return -1;
  }
  return i + 2;
}
