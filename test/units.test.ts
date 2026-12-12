import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitCommand } from "../src/config.ts";
import { EscapeReader, latin1Encode } from "../src/escapes.ts";
import { type InputPiece, KeyParser } from "../src/keys.ts";
import { ListInput, listKey } from "../src/listkeys.ts";
import { ModeTracker } from "../src/modes.ts";
import { Prompt } from "../src/prompt.ts";
import { encodeData, encodeJson, type Frame, FrameDecoder } from "../src/protocol.ts";
import { findRepos, namesPlace, parseTarget } from "../src/repos.ts";
import { answerQuery, ReplyCollector } from "../src/replies.ts";

const enc = (s: string) => latin1Encode(s);

/** Feed `bytes` to `push` split into two pieces at every offset, and in single bytes. */
function everySplit<T>(bytes: Uint8Array, make: () => { push: (b: Uint8Array) => T[] }): T[][] {
  const results: T[][] = [];
  for (let cut = 0; cut <= bytes.length; cut++) {
    const p = make();
    results.push([...p.push(bytes.slice(0, cut)), ...p.push(bytes.slice(cut))]);
  }
  const p = make();
  const singles: T[] = [];
  for (const b of bytes) singles.push(...p.push(new Uint8Array([b])));
  results.push(singles);
  return results;
}

describe("frames", () => {
  test("decode the same however the stream is split", () => {
    const stream = new Uint8Array([
      ...encodeJson({ id: 1, op: "hello" }),
      ...encodeData(enc("\x1b[?2004hhello")),
      ...encodeJson({ ev: "detached", reason: "requested", reset: "\x1b[0m" }),
    ]);
    const whole = new FrameDecoder().push(stream);
    expect(whole.length).toBe(3);
    for (const got of everySplit<Frame>(stream, () => new FrameDecoder())) expect(got).toEqual(whole);
  });

  test("refuse a frame claiming to be huge", () => {
    const bad = new Uint8Array([0x44, 0xff, 0xff, 0xff, 0xff]);
    expect(() => new FrameDecoder().push(bad)).toThrow(/limit/);
  });
});

describe("escape reader", () => {
  const sample = "text\x1b[?2004h\x1b]2;title\x07\x1b[>1u\x1b_Gi=1,a=q;AAAA\x1b\\\x1bP>|WezTerm\x1b\\\x1b[38;5;1mred\x1b7";
  test("finds the same sequences at every split", () => {
    const whole = new EscapeReader().push(sample);
    expect(whole.map(t => t.type)).toEqual(["csi", "osc", "csi", "string", "string", "csi", "esc"]);
    for (const got of everySplit(enc(sample), () => new EscapeReader())) expect(got).toEqual(whole);
  });

  test("an ESC that interrupts a string starts a new sequence", () => {
    const toks = new EscapeReader().push("\x1b]2;cut\x1b[?25l");
    expect(toks.map(t => t.raw)).toEqual(["\x1b[?25l"]);
  });
});

describe("mode tracker", () => {
  const omp = "\x1b[?2004h\x1b[?1l\x1b[?9001h\x1b[>3u\x1b[?1006h\x1b[?1000h\x1b[?25l\x1b]0;my chat\x07";

  test("replays and resets what the chat turned on, at every split", () => {
    for (let cut = 0; cut <= omp.length; cut++) {
      const t = new ModeTracker();
      t.feed(omp.slice(0, cut));
      t.feed(omp.slice(cut));
      expect(t.isSet(2004)).toBe(true);
      expect(t.kittyFlags).toBe(3);
      expect(t.title).toBe("my chat");
      const replay = t.replay();
      for (const want of ["\x1b[?2004h", "\x1b[?9001h", "\x1b[?1006h", "\x1b[?1000h", "\x1b[?25l", "\x1b[>3u"]) expect(replay).toContain(want);
      expect(replay).not.toContain("\x1b[?1l"); // ?1 off is the default; nothing to replay
      const reset = t.reset();
      for (const want of ["\x1b[?2004l", "\x1b[?9001l", "\x1b[?1006l", "\x1b[?1000l", "\x1b[?25h", "\x1b[<1u"]) expect(reset).toContain(want);
    }
  });

  test("tracks kitty pushes, pops and sets", () => {
    const t = new ModeTracker();
    t.feed("\x1b[>1u\x1b[>5u");
    expect(t.kittyDepth).toBe(2);
    t.feed("\x1b[=2;2u");
    expect(t.kittyFlags).toBe(7);
    t.feed("\x1b[<u");
    expect(t.kittyFlags).toBe(1);
    t.feed("\x1b[<5u");
    expect(t.kittyDepth).toBe(0);
    expect(t.reset()).not.toContain("\x1b[<");
  });

  test("the main and alternate screens keep separate kitty stacks, each undone on its own screen", () => {
    const t = new ModeTracker();
    t.feed("\x1b[>5u\x1b[?1049h\x1b[>1u");
    expect(t.kittyFlags).toBe(1);
    expect(t.kittyDepth).toBe(1);
    // Leaving: pop the alternate push before leaving that screen, then the main push on the main screen.
    expect(t.reset()).toBe("\x1b[<1u\x1b[?1049l\x1b[<1u\x1b[0m");
    // A fresh window gets the main push on the main screen, then the alternate push on the alternate screen.
    expect(t.replay()).toBe("\x1b[>5u\x1b[?1049h\x1b[>1u");
    t.feed("\x1b[?1049l");
    expect(t.kittyFlags).toBe(5);
    t.feed("\x1b[?1049h");
    expect(t.kittyFlags).toBe(1); // the alternate stack is still there on return, as in kitty
  });

  test("an alternate-screen push left behind is still undone when leaving from the main screen", () => {
    const t = new ModeTracker();
    t.feed("\x1b[>5u\x1b[?1049h\x1b[>1u\x1b[?1049l");
    expect(t.reset()).toBe("\x1b[?1049h\x1b[<1u\x1b[?1049l\x1b[<1u\x1b[0m");
    expect(t.replay()).toBe("\x1b[>5u\x1b[?1049h\x1b[>1u\x1b[?1049l");
  });

  test("never replays synchronized output but always ends it", () => {
    const t = new ModeTracker();
    t.feed("\x1b[?2026h");
    expect(t.replay()).not.toContain("2026");
    expect(t.reset()).toContain("\x1b[?2026l");
  });

  test("puts the alternate screen first on replay and last on reset", () => {
    const t = new ModeTracker();
    t.feed("\x1b[?2004h\x1b[?1049h");
    expect(t.replay().indexOf("1049")).toBeLessThan(t.replay().indexOf("2004"));
    expect(t.reset().indexOf("1049")).toBeGreaterThan(t.reset().indexOf("2004"));
  });

  test("spots the queries a chat sends", () => {
    const t = new ModeTracker();
    const q = t.feed("\x1b[c\x1b[>c\x1b[?u\x1b[?2026$p\x1b]11;?\x1b\\\x1b]10;?\x07\x1b[6n\x1b[18t\x1b[>q");
    expect(q.map(x => x.key)).toEqual(["da1", "da2", "kitty-keyboard", "decrqm:2026", "osc:11", "osc:10", "cpr", "xtwinops:18", "xtversion"]);
  });

  test("reads the chat's UTF-8 title, even split inside a character", () => {
    const bytes = new Uint8Array([...enc("\x1b]0;"), ...new TextEncoder().encode("π fix the café bug ✓"), 0x07]);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const t = new ModeTracker();
      t.feed(bytes.slice(0, cut));
      t.feed(bytes.slice(cut));
      expect(t.title).toBe("π fix the café bug ✓");
    }
  });
});

describe("program status (OSC 7501)", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");

  test("reads omp's record as written, at every split", () => {
    // The exact shape omp 19.4.11 writes (utils/run-status.ts formatReport).
    const record = enc(`\x1b]7501;state=blocked:kind=permission:app=omp:msg=${b64("Allow bash: ls -la")}\x1b\\`);
    for (let cut = 0; cut <= record.length; cut++) {
      const t = new ModeTracker();
      t.feed(record.slice(0, cut));
      t.feed(record.slice(cut));
      expect(t.programStatus).toEqual({ state: "blocked", kind: "permission", msg: "Allow bash: ls -la" });
    }
  });

  test("follows the run through its states and clears", () => {
    const t = new ModeTracker();
    for (const state of ["working", "done", "idle"] as const) {
      t.feed(`\x1b]7501;state=${state}:app=omp\x1b\\`);
      expect(t.programStatus).toEqual({ state });
    }
    t.feed(`\x1b]7501;state=error:app=omp:msg=${b64("HTTP 429")}\x07`);
    expect(t.programStatus).toEqual({ state: "error", msg: "HTTP 429" });
    t.feed("\x1b]7501;state=clear\x1b\\");
    expect(t.programStatus).toBeUndefined();
  });

  test("ignores the support query, sub-records, unknown states and control characters", () => {
    const t = new ModeTracker();
    t.feed("\x1b]7501;state=working:app=omp\x1b\\");
    t.feed("\x1b]7501;?\x1b\\");
    t.feed("\x1b]7501;id=task-1:state=done\x1b\\");
    t.feed("\x1b]7501;state=sleeping\x1b\\");
    expect(t.programStatus).toEqual({ state: "working" });
    t.feed(`\x1b]7501;state=blocked:kind=question:msg=${b64("pick\x1b[31m one\nplease")}\x1b\\`);
    expect(t.programStatus?.msg).toBe("pick [31m one please");
  });
});

describe("terminal replies", () => {
  const wezterm =
    "\x1b[?0u\x1b[?2026;2$y\x1b[?9001;0$y\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\\x1b[6;20;10t\x1bP>|WezTerm 2024\x1b\\\x1b[>1;277;0c\x1b[?65;4;6;18;22c";

  test("are collected at every split, and DA1 ends the probe", () => {
    for (let cut = 0; cut <= wezterm.length; cut++) {
      const c = new ReplyCollector();
      c.push(enc(wezterm.slice(0, cut)));
      c.push(enc(wezterm.slice(cut)));
      expect(c.done).toBe(true);
      expect(Object.keys(c.replies).sort()).toEqual(["da1", "da2", "decrqm:2026", "decrqm:9001", "kitty-keyboard", "osc:11", "xtversion", "xtwinops:16"]);
    }
  });

  test("answer the chat's queries as the terminal would, with the chat's own state", () => {
    const c = new ReplyCollector();
    c.push(enc(wezterm));
    const chat = new ModeTracker();
    chat.feed("\x1b[>5u\x1b[?2026h");
    const [da1, kitty, sync, w32, bg, unknown, size] = chat.feed("\x1b[c\x1b[?u\x1b[?2026$p\x1b[?9001$p\x1b]11;?\x07\x1b[?1234$p\x1b[14t");
    const ans = (q: typeof da1) => answerQuery(q!, c.replies, chat, 100, 30);
    expect(ans(da1)).toBe("\x1b[?65;4;6;18;22c");
    expect(ans(kitty)).toBe("\x1b[?5u");
    expect(ans(sync)).toBe("\x1b[?2026;1$y");
    expect(ans(w32)).toBe("\x1b[?9001;0$y"); // the terminal did not know it, so neither do we
    expect(ans(bg)).toBe("\x1b]11;rgb:1e1e/1e1e/2e2e\x07"); // same terminator as the query
    expect(ans(unknown)).toBeUndefined(); // never asked of the real terminal: stay silent
    expect(ans(size)).toBe("\x1b[4;600;1000t");
  });

  test("keys typed during the probe are kept, in order", () => {
    const c = new ReplyCollector();
    c.push(enc("n\x1b[?0u"));
    c.push(enc("hi\x1b[?65;4c\r"));
    expect(c.done).toBe(true);
    expect(Buffer.from(c.leftover()).toString("latin1")).toBe("nhi\r");
  });

  test("non-ASCII text typed during the probe comes through intact", () => {
    // π is CF 80: byte 0x80 is where a windows-1252 decoder would swap in another character.
    const typed = new TextEncoder().encode("π café “ok” 😀");
    const c = new ReplyCollector();
    c.push(new Uint8Array([...typed, ...enc("\x1b[?65;4c")]));
    expect(new TextDecoder().decode(c.leftover())).toBe("π café “ok” 😀");
  });

  test("stay silent when the terminal never answered", () => {
    const chat = new ModeTracker();
    const [kitty] = chat.feed("\x1b[?u");
    expect(answerQuery(kitty!, {}, chat, 80, 24)).toBeUndefined();
  });
});

describe("key parser", () => {
  const actions = (pieces: InputPiece[]) => pieces.filter(p => p.kind === "action").map(p => (p.kind === "action" ? p.action : null));
  const passed = (pieces: InputPiece[]) => Buffer.concat(pieces.filter(p => p.kind === "bytes").map(p => (p.kind === "bytes" ? p.bytes : new Uint8Array()))).toString("latin1");

  const cases: [string, string, unknown][] = [
    ["legacy Alt+0", "\x1b0", { kind: "leave" }],
    ["legacy Alt+3", "\x1b3", { kind: "jump", index: 3 }],
    ["Ctrl+\\", "\x1c", { kind: "leave" }],
    ["kitty Alt+0", "\x1b[48;3u", { kind: "leave" }],
    ["kitty Alt+0 with event type", "\x1b[48;3:1u", { kind: "leave" }],
    ["kitty Alt+2 with alternate keys", "\x1b[50:64;3u", { kind: "jump", index: 2 }],
    ["kitty Alt+Shift+1 counts as Alt+1", "\x1b[49;4u", { kind: "jump", index: 1 }],
    ["kitty Ctrl+\\", "\x1b[92;5u", { kind: "leave" }],
    ["kitty Alt+0 with Num Lock on", "\x1b[48;131u", { kind: "leave" }],
    ["kitty Alt+0 with Caps Lock on", "\x1b[48;67u", { kind: "leave" }],
    ["kitty Alt+4 with both locks on", "\x1b[52;195u", { kind: "jump", index: 4 }],
    ["kitty Ctrl+\\ with Num Lock on", "\x1b[92;133u", { kind: "leave" }],
    ["modifyOtherKeys Alt+0", "\x1b[27;3;48~", { kind: "leave" }],
    ["win32 Alt+0 down", "\x1b[48;11;48;1;2;1_", { kind: "leave" }],
    ["win32 right-Alt+5 down", "\x1b[53;6;53;1;1;1_", { kind: "jump", index: 5 }],
    ["win32 Ctrl+\\ down", "\x1b[220;43;28;1;8;1_", { kind: "leave" }],
  ];

  for (const [name, seq, want] of cases) {
    test(`${name} is caught at every split and never passed on`, () => {
      const input = `ab${seq}cd`;
      for (const got of everySplit(enc(input), () => new KeyParser())) {
        expect(actions(got)).toEqual([want as never]);
        expect(passed(got)).toBe("abcd");
      }
    });
  }

  test("releases and repeats of our keys are swallowed, not passed on", () => {
    const p = new KeyParser();
    const got = [...p.push(enc("\x1b[48;3:3u")), ...p.push(enc("\x1b[48;11;48;0;2;1_"))];
    expect(actions(got)).toEqual([]);
    expect(passed(got)).toBe("");
  });

  test("other keys pass through untouched in every encoding", () => {
    const other = "\x1b[A\x1bb\x1b[97;3u\x1b[27;5;97~\x1b[65;30;97;1;0;1_\x1b[200~paste\x1b[201~\x1bOP\x7fé";
    for (const got of everySplit(new TextEncoder().encode(other), () => new KeyParser())) {
      expect(actions(got)).toEqual([]);
      expect(Buffer.concat(got.map(p => (p.kind === "bytes" ? p.bytes : new Uint8Array()))).toString()).toBe(other);
    }
  });

  test("with a lock key on, repeats and releases of our keys are swallowed, and Ctrl+Alt+0 is not ours", () => {
    const p = new KeyParser();
    const got = [...p.push(enc("\x1b[48;131:2u")), ...p.push(enc("\x1b[48;131:3u"))];
    expect(actions(got)).toEqual([]);
    expect(passed(got)).toBe("");
    const ctrlAlt = new KeyParser().push(enc("\x1b[48;135u"));
    expect(actions(ctrlAlt)).toEqual([]);
    expect(passed(ctrlAlt)).toBe("\x1b[48;135u");
  });

  test("a lone ESC is held until flushed, then passed on", () => {
    const p = new KeyParser();
    expect(p.push(enc("\x1b"))).toEqual([]);
    expect(p.pending).toBe(true);
    expect(passed(p.flush())).toBe("\x1b");
  });

  test("Alt+digits can be turned off", () => {
    const p = new KeyParser({ altDigits: false, leaveControls: [] });
    const got = p.push(enc("\x1b0\x1c"));
    expect(actions(got)).toEqual([]);
    expect(passed(got)).toBe("\x1b0\x1c");
  });
});

describe("list keys", () => {
  test("a character whose bytes arrive in two reads comes out whole", () => {
    const input = new ListInput();
    expect(input.push(new Uint8Array([0x61, 0xcf]))).toEqual(["a"]);
    expect(input.push(new Uint8Array([0x80, 0x62]))).toEqual(["π", "b"]);
  });

  test("an arrow split across reads comes out as one key, at every split", () => {
    const keys = "x\x1b[B\x1bOAy";
    for (const got of everySplit(enc(keys), () => new ListInput())) expect(got.flat()).toEqual(["x", "\x1b[B", "\x1bOA", "y"]);
  });

  test("a lone ESC is held, then comes out as the Esc key", () => {
    const input = new ListInput();
    expect(input.push(enc("ab\x1b"))).toEqual(["a", "b"]);
    expect(input.pending).toBe(true);
    expect(input.flush()).toEqual(["\x1b"]);
    expect(input.pending).toBe(false);
  });

  test("an ESC followed by a digit in the next read is Alt+digit", () => {
    const input = new ListInput();
    expect(input.push(enc("\x1b"))).toEqual([]);
    expect(input.push(enc("2"))).toEqual(["\x1b2"]);
  });

  test("keys get names; letters, digits and spaces type", () => {
    expect(listKey("\x1b[A")).toEqual({ name: "up" });
    expect(listKey("\x1bOB")).toEqual({ name: "down" });
    expect(listKey("\x1b[5~")).toEqual({ name: "pageup" });
    expect(listKey("\r")).toEqual({ name: "enter" });
    expect(listKey("\x18")).toEqual({ name: "ctrl-x" });
    expect(listKey("\x1b3")).toEqual({ name: "alt-3" });
    expect(listKey("\x1b0")).toBeNull();
    expect(listKey("n")).toEqual({ text: "n" });
    expect(listKey("7")).toEqual({ text: "7" });
    expect(listKey(" ")).toEqual({ text: " " });
    expect(listKey("π")).toEqual({ text: "π" });
    expect(listKey("\x1b[99;9X")).toBeNull();
    expect(listKey("\x02")).toBeNull();
  });
});

describe("prompt", () => {
  test("edits at the cursor, by characters", () => {
    const p = new Prompt();
    p.insert("fix 🐛 now");
    expect(p.text).toBe("fix 🐛 now");
    p.left();
    p.left();
    p.left();
    p.left();
    expect(p.parts).toEqual({ before: "fix 🐛", at: " ", after: "now" });
    p.backspace();
    expect(p.text).toBe("fix  now");
    p.insert("the");
    expect(p.text).toBe("fix the now");
    p.deleteForward();
    expect(p.text).toBe("fix thenow");
    p.killToEnd();
    expect(p.text).toBe("fix the");
    p.killWord();
    expect(p.text).toBe("fix ");
    p.home();
    p.insert("> ");
    expect(p.text).toBe("> fix ");
    p.killToStart();
    expect(p.text).toBe("fix ");
    p.end();
    expect(p.atEnd).toBe(true);
    p.clear();
    expect(p.empty).toBe(true);
  });

  test("set puts the cursor at the end", () => {
    const p = new Prompt();
    p.set("@repo ");
    expect(p.cursor).toBe(6);
    expect(p.atEnd).toBe(true);
  });
});

describe("config", () => {
  test("splits a command with quotes", () => {
    expect(splitCommand(`my-omp --flag "a b" 'c d' ""`)).toEqual(["my-omp", "--flag", "a b", "c d", ""]);
    expect(() => splitCommand(`omp "open`)).toThrow(/unclosed/);
  });
});

describe("repos", () => {
  test("finds repos one level down and reads @repo lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-agents-repos-"));
    try {
      for (const name of ["alpha", "alphabet", "beta", "notes"]) mkdirSync(join(dir, name, name === "notes" ? "x" : ".git"), { recursive: true });
      const repos = findRepos([dir]);
      expect(repos.map(r => r.name)).toEqual(["alpha", "alphabet", "beta"]);
      expect(parseTarget("@beta fix the bug", repos, dir)).toEqual({ cwd: join(dir, "beta"), prompt: "fix the bug" });
      expect(parseTarget("@alpha", repos, dir)).toEqual({ cwd: join(dir, "alpha"), prompt: undefined });
      expect(parseTarget("@alp", repos, dir)).toEqual({ error: "@alp matches 2 repos: alpha, alphabet" });
      expect(parseTarget("@zzz", repos, dir)).toEqual({ error: "no repo matches @zzz" });
      expect(parseTarget("./notes hi", repos, dir)).toEqual({ cwd: join(dir, "notes"), prompt: "hi" });
      expect(parseTarget("just a message", repos, dir)).toEqual({ cwd: dir, prompt: "just a message" });
      expect(parseTarget("", repos, dir)).toEqual({ cwd: dir, prompt: undefined });
      expect(parseTarget(".", repos, dir)).toEqual({ cwd: dir, prompt: undefined });
      expect(parseTarget(".. look around", repos, join(dir, "notes"))).toEqual({ cwd: dir, prompt: "look around" });
      expect(namesPlace("@beta")).toBe(true);
      expect(namesPlace("~/x hi")).toBe(true);
      expect(namesPlace(".")).toBe(true);
      expect(namesPlace("hey")).toBe(false);
      expect(namesPlace("...hmm")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
