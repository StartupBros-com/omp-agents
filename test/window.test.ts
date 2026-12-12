import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SessionInfo } from "../src/protocol.ts";
import { pidAlive, Sandbox, waitFor, Window } from "./helpers.ts";

/**
 * The real CLI in a pseudo-terminal, as a user's window runs it. These tests
 * start the service the way a user does: the first window starts it.
 */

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

/** The session id of a process (Linux /proc). */
function sessionOf(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // Fields after the command name, which is in parentheses and may contain spaces: state, ppid, pgrp, session.
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]!;
}

async function sessions(b: Sandbox): Promise<SessionInfo[]> {
  const c = await b.connect();
  const list = await c.request<SessionInfo[]>({ op: "list" });
  c.close();
  return list;
}

const LEAVE_KEYS: [string, string][] = [
  ["legacy Alt+0", "\x1b0"],
  ["Ctrl+\\", "\x1c"],
  ["kitty Alt+0", "\x1b[48;3u"],
  ["win32 Alt+0", "\x1b[48;11;48;1;2;1_"],
];

describe("window", () => {
  for (const [name, key] of LEAVE_KEYS) {
    test(`${name} leaves the chat and never reaches it`, async () => {
      box = new Sandbox({ FIXTURE_DRAW_ON_START: "1" });
      const w = open(["new"]);
      await w.out.waitFor(/SCREEN 100x30/, 8000);
      w.type("hello");
      await waitFor(() => Buffer.from(box!.received()).toString().includes("hello"), 3000, "typing to reach the chat");
      const before = w.out.mark();
      w.type(key);
      await w.out.waitFor(/1 running/, 3000, before);
      w.type("more"); // typed in the list now, not the chat
      await Bun.sleep(300);
      const got = Buffer.from(box.received()).toString("latin1");
      expect(got).toBe("hello");
    });
  }

  test("the leave signal (Left on an empty omp prompt) leaves the chat and never reaches the terminal", async () => {
    box = new Sandbox({ FIXTURE_DRAW_ON_START: "1", FIXTURE_LEAVE_ON_LEFT: "1" });
    const w = open(["new"]);
    await w.out.waitFor(/SCREEN 100x30/, 8000);
    const before = w.out.mark();
    w.type("\x1b[D");
    await w.out.waitFor(/1 running/, 3000, before);
    // omp got the Left; the window acted on what the chat wrote back.
    expect(Buffer.from(box.received()).toString("latin1")).toBe("\x1b[D");
    expect(w.out.text).not.toContain("\x1b_omp-agents");
    expect(w.out.text).not.toContain("leave\x1b\\");
    w.type("more"); // typed in the list now, not the chat
    await Bun.sleep(300);
    expect(Buffer.from(box.received()).toString("latin1")).toBe("\x1b[D");
  });

  test("Alt+1..9 jumps from one chat straight into another", async () => {
    box = new Sandbox({ FIXTURE_DRAW_ON_START: "1" });
    const w = open(["new"]);
    await w.out.waitFor(/SCREEN/, 8000);
    const left = w.out.mark();
    w.type("\x1b0");
    await w.out.waitFor(/1 running/, 3000, left);
    w.type(".\r"); // second chat here, no message: opens it
    await waitFor(async () => (await sessions(box!)).length === 2, 5000, "a second chat");
    await waitFor(async () => (await sessions(box!))[1]!.attached, 5000, "the second chat to open");
    w.type("\x1b1");
    await waitFor(async () => {
      const list = await sessions(box!);
      return list[0]!.attached && !list[1]!.attached;
    }, 5000, "chat 1 to be open instead");
    w.type("ping\r");
    await w.out.waitFor("pong");
  });

  test("a second Ctrl+X ends the chat the first one named, even if rows moved in between", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const c = await box.connect();
    await c.request({ op: "new", cwd: box.dir, name: "gone", argv: ["sh", "-c", "exit 0"], env: box.env });
    await c.request({ op: "new", cwd: box.dir, name: "asked", argv: ["sleep", "60"], env: box.env });
    await c.request({ op: "new", cwd: box.dir, name: "other", argv: ["sleep", "60"], env: box.env });
    await waitFor(async () => (await sessions(box!))[0]!.state === "exited", 3000, "the first chat to end");
    const w = open([]);
    await w.out.waitFor(/2 running/, 8000);
    const mark = w.out.mark();
    w.type("\x1b[B\x18"); // highlight the second row, "asked", and press Ctrl+X once
    await w.out.waitFor(/Press ctrl\+x again to end asked/, 3000, mark);
    await c.request({ op: "kill", session: "gone" }); // another window clears the ended chat: rows move up
    await waitFor(async () => (await sessions(box!)).length === 2, 3000, "the ended chat to be cleared");
    await Bun.sleep(200); // let the list update reach the window
    w.type("\x18");
    const byName = async (name: string) => (await sessions(box!)).find(s => s.name === name)!;
    await waitFor(async () => (await byName("asked")).state === "exited", 5000, "the chat the question named to end");
    expect((await byName("other")).state).toBe("running");
    c.close();
  });

  test("keys typed together on the list open one chat, not two at once", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const c = await box.connect();
    await c.request({ op: "new", cwd: box.dir, argv: ["sleep", "60"], env: box.env });
    await c.request({ op: "new", cwd: box.dir, argv: ["sleep", "60"], env: box.env });
    c.close();
    const w = open([]);
    await w.out.waitFor(/2 running/, 8000);
    w.type("\x1b1\x1b2"); // one read: Alt+1 opens chat 1; Alt+2 must not open chat 2 behind it
    await waitFor(async () => (await sessions(box!))[0]!.attached, 5000, "chat 1 to open");
    await Bun.sleep(500);
    const list = await sessions(box);
    expect(list.map(s => s.attached)).toEqual([true, false]);
  });

  test("leaving puts the window back: modes the chat turned on are turned off", async () => {
    box = new Sandbox({ FIXTURE_DRAW_ON_START: "1" });
    const w = open(["new"]);
    await w.out.waitFor(/SCREEN/, 8000);
    const mark = w.out.mark();
    w.type("\x1c");
    await w.out.waitFor(/1 running/, 3000, mark);
    const after = w.out.text.slice(mark);
    expect(after).toContain("\x1b[?2004l");
    expect(after).toContain("\x1b[<1u");
  });

  test("closing the window leaves the service and the chat running", async () => {
    box = new Sandbox({ FIXTURE_DRAW_ON_START: "1" });
    const w = open(["new"]);
    await w.out.waitFor(/SCREEN/, 8000);
    const [chat] = await sessions(box);
    const servicePid = Number(readFileSync(box.paths.logFile, "utf8").match(/started pid (\d+)/)?.[1]);
    expect(servicePid).toBeGreaterThan(0);
    // A terminal closing a tab may signal the tab's whole session, so the service must live in its own.
    expect(sessionOf(servicePid)).not.toBe(sessionOf(w.proc.pid));
    w.close(); // the tab goes away; the client gets SIGHUP
    await w.proc.exited;
    await Bun.sleep(300);
    expect(pidAlive(servicePid)).toBe(true);
    expect(pidAlive(chat!.pid)).toBe(true);
    const again = open(["attach", "1"]);
    await again.out.waitFor(/SCREEN 100x30/, 5000);
    again.type("ping\r");
    await again.out.waitFor("pong");
  });

  test("a first message starts the chat in the background and stays on the list", async () => {
    box = new Sandbox({ FIXTURE_DRAW_ON_START: "1" });
    const w = open([]);
    // Typed straight away, with no key first, while the window may still be asking the terminal what it supports: nothing may be lost.
    w.type("hello there\r");
    await w.out.waitFor(/Started/, 5000);
    const [chat] = await sessions(box);
    expect(chat!.argv.at(-1)).toBe("hello there");
    expect(chat!.attached).toBe(false);
  });

  test("Ctrl+C on an empty prompt quits the list and says the chats are still running", async () => {
    box = new Sandbox({ FIXTURE_DRAW_ON_START: "1" });
    const w = open(["new"]);
    await w.out.waitFor(/SCREEN/, 8000);
    const left = w.out.mark();
    w.type("\x1c");
    await w.out.waitFor(/1 running/, 3000, left);
    w.type("\x03");
    await w.proc.exited;
    expect(w.out.text).toContain("1 chat still running");
    expect((await sessions(box)).length).toBe(1);
  });
});
