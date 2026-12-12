import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionInfo } from "../src/protocol.ts";
import { Sandbox, waitFor, Window } from "./helpers.ts";

/** The list screen in a pseudo-terminal: one prompt that is always on, arrows that always move. */

let box: Sandbox | undefined;
const windows: Window[] = [];
afterEach(async () => {
  for (const w of windows.splice(0)) {
    try {
      w.proc.kill("SIGKILL");
    } catch {
      // gone
    }
  }
  await box?.cleanup();
  box = undefined;
});

function open(args: string[], cols = 100, rows = 30): Window {
  const w = new Window(args, box!.env, cols, rows);
  windows.push(w);
  return w;
}

async function sessions(b: Sandbox): Promise<SessionInfo[]> {
  const c = await b.connect();
  const list = await c.request<SessionInfo[]>({ op: "list" });
  c.close();
  return list;
}

/** A service with `names.length` long-running chats, and a window on its list. */
async function listWith(names: string[], rows = 30): Promise<Window> {
  box = new Sandbox();
  await box.startDaemon();
  const c = await box.connect();
  for (const name of names) await c.request({ op: "new", cwd: box.dir, name, argv: ["sleep", "60"], env: box.env });
  c.close();
  const w = open([], 100, rows);
  await w.out.waitFor(new RegExp(`${names.length} running`), 8000);
  return w;
}

/** Waits until the list is redrawn with the row numbered `n` highlighted. */
async function highlighted(w: Window, n: number, from: number): Promise<void> {
  await w.out.waitFor(new RegExp(`\\x1b\\[7m ${n}  `), 3000, from);
}

/** Waits until the prompt line shows `text` with the cursor after it. (The window's output is kept as latin1, one char per byte.) */
async function prompted(w: Window, text: string, from: number): Promise<void> {
  await w.out.waitFor(Buffer.from(`›\x1b[0m ${text}\x1b[7m \x1b[0m`, "utf8").toString("latin1"), 3000, from);
}

describe("list keys", () => {
  test("arrows move the highlight while a message is typed; Esc clears it; Enter on the empty prompt opens the highlighted chat", async () => {
    const w = await listWith(["one", "two"]);
    let mark = w.out.mark();
    w.type("draft");
    await prompted(w, "draft", mark);
    mark = w.out.mark();
    w.type("\x1b[B");
    await highlighted(w, 2, mark);
    await prompted(w, "draft", mark); // the typed text stays
    w.type("\x1b");
    await Bun.sleep(100); // a lone ESC waits briefly to see if more of a key follows
    w.type("\r");
    await waitFor(async () => (await sessions(box!))[1]!.attached, 5000, "the highlighted chat to open");
    expect((await sessions(box!))[0]!.attached).toBe(false);
  });

  test("Right on an empty prompt opens the highlighted chat", async () => {
    const w = await listWith(["one", "two"]);
    w.type("\x1b[B\x1b[C");
    await waitFor(async () => (await sessions(box!))[1]!.attached, 5000, "the highlighted chat to open");
  });

  test("an arrow whose ESC arrives in one read and the rest in the next still moves, and types nothing", async () => {
    const w = await listWith(["one", "two"]);
    const mark = w.out.mark();
    w.type("\x1b");
    await Bun.sleep(5);
    w.type("[B");
    await highlighted(w, 2, mark);
    await Bun.sleep(100);
    expect(w.out.text.slice(mark)).not.toContain("[B");
  });

  test("digits type; Alt+1..9 opens a chat", async () => {
    const w = await listWith(["one", "two"]);
    const mark = w.out.mark();
    w.type("1");
    await prompted(w, "1", mark);
    expect((await sessions(box!)).some(s => s.attached)).toBe(false);
    w.type("\x1b2");
    await waitFor(async () => (await sessions(box!))[1]!.attached, 5000, "chat 2 to open");
  });

  test("Home and End move the highlight even with a message typed, and leave the message alone", async () => {
    const w = await listWith(["one", "two", "three"]);
    let mark = w.out.mark();
    w.type("draft");
    await prompted(w, "draft", mark);
    mark = w.out.mark();
    w.type("\x1b[F");
    await highlighted(w, 3, mark);
    await prompted(w, "draft", mark);
    mark = w.out.mark();
    w.type("\x1b[H");
    await highlighted(w, 1, mark);
    await prompted(w, "draft", mark);
  });

  test("after leaving a chat that turned paste mode off and on, the list has it on again", async () => {
    // The fixture chat turns bracketed paste on; leaving resets every mode the chat set, then the list sets its own.
    box = new Sandbox({ FIXTURE_DRAW_ON_START: "1" });
    const w = open(["new"]);
    await w.out.waitFor(/SCREEN/, 8000);
    const left = w.out.mark();
    w.type("\x1b0");
    await w.out.waitFor(/1 running/, 3000, left);
    const toggles = [...w.out.text.slice(left).matchAll(/\x1b\[\?2004([hl])/g)].map(m => m[1]);
    expect(toggles.at(-1)).toBe("h");
    const mark = w.out.mark();
    w.type("\x1b[200~first\rsecond\r\x1b[201~");
    await prompted(w, "first second ", mark);
    await Bun.sleep(300);
    expect((await sessions(box)).length).toBe(1);
  });

  test("End and PgUp keep the highlighted row on screen when there are more chats than rows", async () => {
    const w = await listWith(["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9"], 12);
    let mark = w.out.mark();
    w.type("\x1b[F");
    await highlighted(w, 9, mark);
    mark = w.out.mark();
    w.type("\x1b[5~");
    await highlighted(w, 3, mark);
  });

  test("a message under 4 characters starts no chat", async () => {
    box = new Sandbox();
    const w = open([]);
    await w.out.waitFor(/0 chats/, 8000);
    const mark = w.out.mark();
    w.type("abc\r");
    await w.out.waitFor(/Type at least 4 characters/, 3000, mark);
    await Bun.sleep(300);
    expect(await sessions(box)).toEqual([]);
  });

  test("a pasted message's line breaks start nothing; Enter then starts one chat with all of it", async () => {
    box = new Sandbox();
    const w = open([]);
    await w.out.waitFor(/0 chats/, 8000);
    const mark = w.out.mark();
    w.type("\x1b[200~line one\rline two\r\x1b[201~");
    await prompted(w, "line one line two ", mark);
    await Bun.sleep(300);
    expect(await sessions(box)).toEqual([]);
    w.type("\r");
    await waitFor(async () => (await sessions(box!)).length === 1, 5000, "one chat to start");
    expect((await sessions(box))[0]!.argv.at(-1)).toBe("line one line two");
  });

  test("@ and part of a name: Down picks the second repo, Tab takes it, and the chat starts there", async () => {
    box = new Sandbox();
    const projects = join(box.dir, "projects");
    for (const name of ["alpha-one", "alpha-two", "beta"]) mkdirSync(join(projects, name, ".git"), { recursive: true });
    writeFileSync(box.paths.configFile, JSON.stringify({ projects: [projects] }));
    const w = open([]);
    await w.out.waitFor(/0 chats/, 8000);
    let mark = w.out.mark();
    w.type("@alp");
    await w.out.waitFor("\x1b[7m alpha-one \x1b[0m", 3000, mark);
    mark = w.out.mark();
    w.type("\x1b[B");
    await w.out.waitFor("\x1b[7m alpha-two \x1b[0m", 3000, mark);
    mark = w.out.mark();
    w.type("\t");
    await prompted(w, "@alpha-two ", mark);
    w.type("add a test\r");
    await waitFor(async () => (await sessions(box!)).length === 1, 5000, "the chat to start");
    const [chat] = await sessions(box);
    expect(chat!.cwd).toBe(join(projects, "alpha-two"));
    expect(chat!.argv.at(-1)).toBe("add a test");
  });

  test("Enter on a partly typed @name takes the highlighted repo instead of starting a chat", async () => {
    box = new Sandbox();
    const projects = join(box.dir, "projects");
    for (const name of ["alpha-one", "alpha-two"]) mkdirSync(join(projects, name, ".git"), { recursive: true });
    writeFileSync(box.paths.configFile, JSON.stringify({ projects: [projects] }));
    const w = open([]);
    await w.out.waitFor(/0 chats/, 8000);
    const mark = w.out.mark();
    w.type("@alp\x1b[B\r");
    await prompted(w, "@alpha-two ", mark);
    await Bun.sleep(300);
    expect(await sessions(box)).toEqual([]);
  });

  test("Ctrl+X clears an ended chat at once; on a running chat one press alone ends nothing", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const c = await box.connect();
    await c.request({ op: "new", cwd: box.dir, name: "gone", argv: ["sh", "-c", "exit 0"], env: box.env });
    await c.request({ op: "new", cwd: box.dir, name: "live", argv: ["sleep", "60"], env: box.env });
    c.close();
    await waitFor(async () => (await sessions(box!))[0]!.state === "exited", 3000, "the first chat to end");
    const w = open([]);
    await w.out.waitFor(/1 running/, 8000);
    w.type("\x18"); // the ended chat is highlighted first
    await waitFor(async () => (await sessions(box!)).length === 1, 3000, "the ended chat to be cleared");
    const mark = w.out.mark();
    w.type("\x18");
    await w.out.waitFor(/Press ctrl\+x again to end live/, 3000, mark);
    await Bun.sleep(2300); // longer than the 2 s a second press has
    const again = w.out.mark();
    w.type("\x18");
    await w.out.waitFor(/Press ctrl\+x again to end live/, 3000, again);
    expect((await sessions(box))[0]!.state).toBe("running");
  });
});

describe("list arrows", () => {
  for (const [name, down, up] of [
    ["normal cursor keys", "\x1b[B", "\x1b[A"],
    ["application cursor keys", "\x1bOB", "\x1bOA"],
  ] as const) {
    test(`Down and Up move the highlight (${name})`, async () => {
      const w = await listWith(["one", "two", "three"]);
      let mark = w.out.mark();
      w.type(down);
      await highlighted(w, 2, mark);
      mark = w.out.mark();
      w.type(down);
      await highlighted(w, 3, mark);
      mark = w.out.mark();
      w.type(up);
      await highlighted(w, 2, mark);
    });
  }
});
