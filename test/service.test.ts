import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection } from "../src/client.ts";
import { Daemon } from "../src/daemon.ts";
import { resolvePaths } from "../src/paths.ts";
import { PROTOCOL_VERSION, type SessionInfo } from "../src/protocol.ts";
import { Collector, pidAlive, Sandbox, waitFor } from "./helpers.ts";

let box: Sandbox | undefined;
/** Fixture chats started in the current test, so `newChat` can wait for each one. */
let started = 0;
afterEach(async () => {
  await box?.cleanup();
  box = undefined;
  started = 0;
});

async function newChat(b: Sandbox, extra: Record<string, unknown> = {}): Promise<SessionInfo> {
  const c = await b.connect();
  const info = await c.request<SessionInfo>({ op: "new", cwd: b.dir, cols: 80, rows: 24, env: b.env, ...extra });
  c.close();
  started += 1;
  await b.ready(started);
  return info;
}

/** Live processes in a process group (Linux /proc). */
function groupMembers(group: number): number[] {
  const members: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // After the command name, which is in parentheses: state, ppid, pgrp.
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === group && state !== "Z") members.push(Number(entry));
    } catch {
      // the process ended while we looked
    }
  }
  return members;
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

async function attach(b: Sandbox, id: string, cols: number, rows: number) {
  const conn = await b.connect();
  const out = new Collector();
  conn.onData = out.push;
  const events: unknown[] = [];
  conn.onEvent = ev => events.push(ev);
  await conn.request({ op: "attach", session: id, cols, rows });
  return { conn, out, events };
}

describe("service", () => {
  test("attaching at the same size still makes the chat draw its screen", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box); // started and idle: it draws nothing until a size change
    const { out, conn } = await attach(box, chat.id, 80, 24);
    await out.waitFor(/SCREEN 80x24/);
    conn.close();
  });

  test("attaching replays the modes the chat turned on before any window saw them", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box);
    const { out, conn, events } = await attach(box, chat.id, 90, 20);
    await out.waitFor(/SCREEN 90x20/);
    expect(out.text).toContain("\x1b[?2004h");
    expect(out.text).toContain("\x1b[>1u");
    conn.event({ ev: "detach" });
    await waitFor(() => events.length > 0, 2000, "the detached event");
    const ev = events[0] as { ev: string; reason: string; reset: string };
    expect(ev).toMatchObject({ ev: "detached", reason: "requested" });
    expect(ev.reset).toContain("\x1b[?2004l");
    expect(ev.reset).toContain("\x1b[<1u");
    conn.close();
  });

  test("closing the window's connection leaves the chat running and answering", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box);
    const first = await attach(box, chat.id, 80, 24);
    await first.out.waitFor("SCREEN");
    first.conn.close();
    await Bun.sleep(200);
    expect(pidAlive(chat.pid)).toBe(true);
    const second = await attach(box, chat.id, 80, 24);
    second.conn.data(new TextEncoder().encode("ping\r"));
    await second.out.waitFor("pong");
    second.conn.close();
  });

  test("a second window takes the chat over and the first is told", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box);
    const a = await attach(box, chat.id, 80, 24);
    const b = await attach(box, chat.id, 80, 24);
    await waitFor(() => a.events.length > 0, 2000, "the stolen event");
    expect(a.events[0]).toMatchObject({ ev: "detached", reason: "stolen" });
    await b.out.waitFor("SCREEN"); // the chat is up and in raw mode
    b.conn.data(new TextEncoder().encode("ping\r"));
    await b.out.waitFor("pong");
    expect(a.out.text).not.toContain("pong");
    a.conn.close();
    b.conn.close();
  });

  test("a large burst of output arrives byte for byte", async () => {
    const total = 6 * 1024 * 1024;
    box = new Sandbox({ FLOOD_BYTES: String(total) });
    await box.startDaemon();
    const chat = await newChat(box);
    const { conn, out } = await attach(box, chat.id, 80, 24);
    await out.waitFor("SCREEN");
    const before = out.text.length;
    conn.data(new TextEncoder().encode("flood\r"));
    await out.waitFor("FLOOD-END", 30000);
    const pattern = out.text.slice(before).replace(/\r?\n?FLOOD-END[\s\S]*$/, "");
    const body = pattern.slice(pattern.indexOf("A"));
    const expected = Buffer.alloc(total);
    for (let i = 0; i < total; i++) expected[i] = 0x41 + ((i % (64 * 1024)) % 26);
    const hash = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
    expect(body.length).toBe(total);
    expect(hash(Buffer.from(body, "latin1"))).toBe(hash(expected));
    conn.close();
  }, 60000);

  test("a large paste reaches the chat byte for byte", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box);
    const { conn, out } = await attach(box, chat.id, 80, 24);
    await out.waitFor("SCREEN");
    const paste = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < paste.length; i++) paste[i] = 0x61 + (i % 26);
    conn.data(new Uint8Array(paste));
    await waitFor(() => box!.received().length >= paste.length, 30000, "the paste to arrive");
    expect(Buffer.from(box.received()).equals(paste)).toBe(true);
    conn.close();
  }, 60000);

  test("with no window attached, the service answers the chat's queries from the saved replies", async () => {
    box = new Sandbox({ FIXTURE_QUERY_ON_START: "1" });
    await box.startDaemon();
    const c = await box.connect();
    await c.request({ op: "terminal-replies", replies: { da1: "\x1b[?65;4c" } });
    c.close();
    await newChat(box);
    await waitFor(() => Buffer.from(box!.received()).toString("latin1").includes("\x1b[?65;4c"), 5000, "the DA1 answer");
  });

  test("with no saved replies, the service stays silent", async () => {
    box = new Sandbox({ FIXTURE_QUERY_ON_START: "1" });
    await box.startDaemon();
    await newChat(box);
    await Bun.sleep(600);
    expect(box.received().length).toBe(0);
  });

  test("a chat that ends is shown as ended, and its window is told", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box);
    const { conn, events, out } = await attach(box, chat.id, 80, 24);
    await out.waitFor("SCREEN");
    conn.data(new TextEncoder().encode("exit\r"));
    await waitFor(() => events.length > 0, 5000, "the exited event");
    expect(events[0]).toMatchObject({ ev: "detached", reason: "exited" });
    const c = await box.connect();
    const list = await c.request<SessionInfo[]>({ op: "list" });
    expect(list[0]).toMatchObject({ state: "exited", exitCode: 3 });
    c.close();
    conn.close();
  });

  test("the list shows what the chat reports: waiting on you, with what for, then done", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box);
    const watcher = await box.connect();
    let latest: SessionInfo[] = [];
    watcher.onEvent = ev => {
      if ((ev as { ev: string }).ev === "sessions") latest = (ev as unknown as { sessions: SessionInfo[] }).sessions;
    };
    await watcher.request({ op: "watch" });
    const { conn, out } = await attach(box, chat.id, 80, 24);
    await out.waitFor("SCREEN");
    conn.data(new TextEncoder().encode("block\r"));
    await waitFor(() => latest[0]?.activity === "blocked", 3000, "the blocked status");
    expect(latest[0]).toMatchObject({ activity: "blocked", blockedOn: "permission", detail: "Allow bash: ls -la", title: "π café" });
    conn.data(new TextEncoder().encode("finish\r"));
    await waitFor(() => latest[0]?.activity === "done", 3000, "the done status");
    expect(latest[0]?.detail).toBeUndefined();
    conn.close();
    watcher.close();
  });

  test("ending a chat kills its process", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const chat = await newChat(box);
    const c = await box.connect();
    await c.request({ op: "kill", session: "1" });
    await waitFor(() => !pidAlive(chat.pid), 5000, "the chat to end");
    c.close();
  });

  test("ending a chat whose program exits but leaves a child that ignores signals ends the child too", async () => {
    box = new Sandbox();
    await box.startDaemon();
    const c = await box.connect();
    const chat = await c.request<SessionInfo>({
      op: "new",
      cwd: box.dir,
      argv: ["sh", "-c", "(trap '' TERM HUP; exec sleep 60) & wait"],
      env: box.env,
    });
    try {
      await waitFor(() => groupMembers(chat.pid).length >= 2, 3000, "the chat's child to start");
      await c.request({ op: "kill", session: chat.id });
      await waitFor(() => groupMembers(chat.pid).length === 0, 6000, "the whole process group to be gone");
    } finally {
      for (const pid of groupMembers(chat.pid)) killQuietly(pid);
      c.close();
    }
  }, 15_000);

  test("stopping the service ends a chat that ignores SIGTERM and SIGHUP before the service exits", async () => {
    box = new Sandbox();
    const service = await box.startDaemon();
    const c = await box.connect();
    const chat = await c.request<SessionInfo>({
      op: "new",
      cwd: box.dir,
      argv: ["sh", "-c", "trap '' TERM HUP; exec sleep 60"],
      env: box.env,
    });
    try {
      await waitFor(() => readFileSync(`/proc/${chat.pid}/cmdline`, "utf8").startsWith("sleep"), 3000, "the chat to be running sleep");
      await c.request({ op: "shutdown" });
      await service.exited;
      await waitFor(() => !pidAlive(chat.pid), 2000, "the chat to be gone once the service has exited");
    } finally {
      killQuietly(chat.pid);
      c.close();
    }
  }, 15_000);

  test("two services started together over a stale socket: one runs, and its socket survives the other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-agents-race-"));
    const paths = resolvePaths({ OMP_AGENTS_HOME: dir });
    mkdirSync(paths.runtimeDir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.socket, ""); // left behind: nothing listens on it
    const a = new Daemon(paths);
    const b = new Daemon(paths);
    try {
      const started = await Promise.all([a.start(), b.start()]);
      expect(started.filter(Boolean).length).toBe(1);
      const winner = started[0] ? a : b;
      const conn = await Connection.open(paths.socket);
      expect((await conn.request<{ version: number }>({ op: "hello", version: PROTOCOL_VERSION })).version).toBe(PROTOCOL_VERSION);
      conn.close();
      await winner.stop();
      expect(existsSync(paths.socket)).toBe(false);
      const next = new Daemon(paths);
      expect(await next.start()).toBe(true); // the lock went with the stopped service
      await next.stop();
    } finally {
      await Promise.all([a.stop(), b.stop()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a socket folder another user could open is made private", async () => {
    const { mkdirSync, chmodSync, statSync } = await import("node:fs");
    box = new Sandbox();
    mkdirSync(box.paths.runtimeDir, { recursive: true });
    chmodSync(box.paths.runtimeDir, 0o777);
    await box.startDaemon();
    expect(statSync(box.paths.runtimeDir).mode & 0o777).toBe(0o700);
    expect(statSync(box.paths.socket).mode & 0o777).toBe(0o600);
  });
});
