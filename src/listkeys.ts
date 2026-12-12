/**
 * Turns the list screen's input into keys: escape sequences whole, other
 * characters one by one. A key can arrive in pieces (an arrow's `ESC` in one
 * read and `[B` in the next, or a character's UTF-8 bytes split in two); the
 * unfinished part is held until the rest comes, or until `flush()`.
 */
export class ListInput {
  #decoder = new TextDecoder();
  #held = "";

  /** True when part of a key is held back. Call `flush()` after a short wait if nothing else arrives. */
  get pending(): boolean {
    return this.#held.length > 0;
  }

  push(bytes: Uint8Array): string[] {
    const text = this.#held + this.#decoder.decode(bytes, { stream: true });
    const cut = unfinishedTail(text);
    this.#held = text.slice(cut);
    return splitKeys(text.slice(0, cut));
  }

  /** What is held, as keys: a lone ESC becomes the Esc key. */
  flush(): string[] {
    const text = this.#held;
    this.#held = "";
    return splitKeys(text);
  }

  /** Forget anything held (the window moved to a chat). */
  drop(): void {
    this.#held = "";
  }
}

/** Where an escape sequence that has not finished yet starts; the text's length when there is none. */
function unfinishedTail(s: string): number {
  const i = s.lastIndexOf("\x1b");
  if (i === -1) return s.length;
  const t = s.slice(i);
  if (t === "\x1b" || t === "\x1bO" || /^\x1b\[[0-?]*[ -/]*$/.test(t)) return i;
  return s.length;
}

/** Split text into keys: escape sequences whole, other characters one by one. */
export function splitKeys(s: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      const m = /^\x1b(\[[0-?]*[ -/]*[@-~]|O.|.)?/s.exec(s.slice(i));
      const len = m?.[0].length ?? 1;
      keys.push(s.slice(i, i + len));
      i += len;
    } else {
      const ch = String.fromCodePoint(s.codePointAt(i)!);
      keys.push(ch);
      i += ch.length;
    }
  }
  return keys;
}

/** Names for the keys the list acts on, in the encodings a terminal sends with no keyboard modes on. */
const NAMES: Record<string, string> = {
  "\r": "enter",
  "\n": "enter",
  "\t": "tab",
  "\x1b[Z": "shift-tab",
  "\x7f": "backspace",
  "\b": "backspace",
  "\x1b": "esc",
  "\x1b[A": "up",
  "\x1bOA": "up",
  "\x1b[B": "down",
  "\x1bOB": "down",
  "\x1b[C": "right",
  "\x1bOC": "right",
  "\x1b[D": "left",
  "\x1bOD": "left",
  "\x1b[H": "home",
  "\x1bOH": "home",
  "\x1b[1~": "home",
  "\x1b[7~": "home",
  "\x1b[F": "end",
  "\x1bOF": "end",
  "\x1b[4~": "end",
  "\x1b[8~": "end",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[3~": "delete",
  "\x1b[200~": "paste-start",
  "\x1b[201~": "paste-end",
  "\x01": "ctrl-a",
  "\x03": "ctrl-c",
  "\x04": "ctrl-d",
  "\x05": "ctrl-e",
  "\x0b": "ctrl-k",
  "\x0c": "ctrl-l",
  "\x15": "ctrl-u",
  "\x17": "ctrl-w",
  "\x1b\x7f": "ctrl-w",
  "\x18": "ctrl-x",
};

/**
 * What a key means on the list: a named key, `alt-N` for Alt+1..9, the text it
 * types, or nothing for keys the list ignores.
 */
export function listKey(key: string): { name: string } | { text: string } | null {
  const name = NAMES[key];
  if (name) return { name };
  const alt = /^\x1b([1-9])$/.exec(key);
  if (alt) return { name: `alt-${alt[1]}` };
  if (key.startsWith("\x1b")) return null;
  if ([...key].every(c => c >= " " && c !== "\x7f")) return { text: key };
  return null;
}
