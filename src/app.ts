import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { type Config, loadConfig } from "./config.ts";
import { Connection, connect, windowEnv } from "./client.ts";
import { DEFAULT_KEYMAP, ESC_WAIT_MS, KeyParser } from "./keys.ts";
import { GENERIC_RESET } from "./modes.ts";
import { type Paths, resolvePaths } from "./paths.ts";
import { PROTOCOL_VERSION, type ServerEvent, type SessionInfo } from "./protocol.ts";
import { findRepos, matchRepos, parseTarget, type Repo } from "./repos.ts";
import { PROBE_QUERIES, ReplyCollector } from "./replies.ts";

const ALT_ON = "\x1b[?1049h\x1b[?25l";
const ALT_OFF = "\x1b[?25h\x1b[?1049l";
const PROBE_TIMEOUT_MS = 500;
/** If the service does not confirm a leave within this time, the window resets itself. */
const LEAVE_TIMEOUT_MS = 700;

export type StartAction = { kind: "list" } | { kind: "attach"; ref: string } | { kind: "new"; line: string };

interface Attached {
  conn: Connection;
  session: SessionInfo;
  keys: KeyParser;
  escTimer: ReturnType<typeof setTimeout> | null;
  leaveTimer: ReturnType<typeof setTimeout> | null;
  /** Chat to open once this one is left (Alt+N from inside a chat). */
  next?: string;
}

type Mode = "probe" | "list" | "input" | "confirm" | "attached" | "busy";

export class App {
  #paths: Paths;
  #config: Config;
  #here = process.cwd();
  #watch!: Connection;
  #sessions: SessionInfo[] = [];
  #selected = 0;
  #mode: Mode = "busy";
  #input = "";
  #message = "";
  /** The chat a pending "end chat?" question is about, by id: rows can move while the question is open. */
  #confirmId: string | null = null;
  /** Keeps a character whose bytes arrive in two reads whole. */
  #decoder = new TextDecoder();
  /** Set from the first await of opening a chat until it is shown or has failed. */
  #opening = false;
  #repos: Repo[] | null = null;
  #attached: Attached | null = null;
  #probe: ReplyCollector | null = null;
  #typedDuringProbe: Uint8Array = new Uint8Array();
  #keylog = process.env.OMP_AGENTS_KEYLOG;
  #exiting = false;

  constructor(paths: Paths = resolvePaths()) {
    this.#paths = paths;
    this.#config = loadConfig(paths.configFile);
  }

  async run(start: StartAction): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("omp-agents needs a terminal");
    this.#watch = await this.#openWatch();
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (chunk: Buffer) => this.#stdin(new Uint8Array(chunk)));
    process.stdout.on("resize", () => this.#resized());
    process.on("SIGWINCH", () => this.#resized());
    for (const sig of ["SIGHUP", "SIGTERM"] as const) process.on(sig, () => this.#quit(true));
    await this.#probeTerminal();
    this.#out(ALT_ON);
    this.#mode = "list";
    this.#render();
    if (start.kind === "attach") await this.#attach(start.ref);
    else if (start.kind === "new") await this.#startChat(start.line);
    // Keys typed while the terminal was being asked what it supports.
    const early = this.#typedDuringProbe;
    this.#typedDuringProbe = new Uint8Array();
    if (early.length) this.#stdin(early);
  }

  async #openWatch(): Promise<Connection> {
    const conn = await connect(this.#paths);
    conn.onEvent = (ev: ServerEvent) => {
      if (ev.ev !== "sessions") return;
      this.#sessions = ev.sessions;
      if (this.#selected >= this.#sessions.length) this.#selected = Math.max(0, this.#sessions.length - 1);
      if (this.#mode !== "attached" && this.#mode !== "probe") this.#render();
    };
    conn.onClose = () => {
      if (this.#exiting) return;
      this.#message = "the omp-agents service stopped; reconnecting…";
      if (this.#mode !== "attached") this.#render();
      setTimeout(() => void this.#reconnect(), 300);
    };
    await conn.request({ op: "watch" });
    return conn;
  }

  async #reconnect(): Promise<void> {
    try {
      this.#watch = await this.#openWatch();
      this.#message = "";
    } catch (err) {
      this.#message = `could not reach the service: ${(err as Error).message}`;
    }
    if (this.#mode !== "attached") this.#render();
  }

  /** Ask this window's terminal what it supports, so chats started in the background behave the same. */
  async #probeTerminal(): Promise<void> {
    this.#mode = "probe";
    this.#probe = new ReplyCollector();
    this.#out(PROBE_QUERIES);
    const deadline = Date.now() + PROBE_TIMEOUT_MS;
    while (!this.#probe.done && Date.now() < deadline) await Bun.sleep(10);
    const replies = this.#probe.replies;
    this.#typedDuringProbe = this.#probe.leftover();
    this.#probe = null;
    if (Object.keys(replies).length) {
      try {
        await this.#watch.request({ op: "terminal-replies", replies });
      } catch {
        // the service will answer nothing for background chats; they still work
      }
    }
  }

  #out(s: string | Uint8Array): void {
    process.stdout.write(s);
  }

  #log(label: string, bytes: Uint8Array): void {
    if (!this.#keylog) return;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(" ");
    try {
      appendFileSync(this.#keylog, `${new Date().toISOString()} ${label} ${hex}\n`);
    } catch {
      // diagnostics only
    }
  }

  #stdin(bytes: Uint8Array): void {
    this.#log(this.#mode, bytes);
    switch (this.#mode) {
      case "probe":
        this.#probe?.push(bytes);
        return;
      case "attached":
        this.#attachedInput(bytes);
        return;
      case "busy":
        return;
      default:
        for (const key of splitKeys(bytes, this.#decoder)) {
          // A key that opened a chat ends the list's turn; the rest of this read is dropped, not run as more list commands.
          if (this.#opening || this.#attached) break;
          this.#listKey(key);
        }
    }
  }

  #listKey(key: string): void {
    if (this.#mode === "input") return this.#inputKey(key);
    if (this.#mode === "confirm") {
      const s = this.#sessions.find(x => x.id === this.#confirmId);
      this.#confirmId = null;
      this.#mode = "list";
      if (key !== "y" && key !== "Y") this.#message = "";
      else if (s) void this.#kill(s);
      else this.#message = "That chat is already gone.";
      return this.#render();
    }
    const n = this.#sessions.length;
    switch (key) {
      case "\x1b[A":
      case "\x1bOA":
      case "k":
        if (n) this.#selected = (this.#selected - 1 + n) % n;
        break;
      case "\x1b[B":
      case "\x1bOB":
      case "j":
        if (n) this.#selected = (this.#selected + 1) % n;
        break;
      case "\r":
      case "\n":
      case "\x1b[C":
        if (n) void this.#attach(this.#sessions[this.#selected]!.id);
        return;
      case "n":
      case "@":
        this.#mode = "input";
        this.#input = key === "@" ? "@" : "";
        this.#message = "";
        break;
      case "x":
        if (n) {
          const s = this.#sessions[this.#selected]!;
          if (s.state === "running") {
            this.#mode = "confirm";
            this.#confirmId = s.id;
            this.#message = `End chat ${this.#selected + 1} (${s.name})? y/n`;
          } else void this.#kill(s);
        }
        break;
      case "q":
      case "\x03":
        return this.#quit(false);
      default: {
        const digit = /^\x1b?([1-9])$/.exec(key);
        if (digit) {
          const i = Number(digit[1]) - 1;
          if (i < n) void this.#attach(this.#sessions[i]!.id);
          return;
        }
        return;
      }
    }
    this.#render();
  }

  #inputKey(key: string): void {
    if (key === "\x1b" || key === "\x03") {
      this.#mode = "list";
      this.#input = "";
    } else if (key === "\r" || key === "\n") {
      const line = this.#input;
      this.#mode = "list";
      this.#input = "";
      void this.#startChat(line);
      return;
    } else if (key === "\x7f" || key === "\b") {
      this.#input = this.#input.slice(0, -1);
    } else if (key === "\x15") {
      this.#input = "";
    } else if (key === "\t") {
      const m = /^@(\S*)$/.exec(this.#input);
      const hit = m ? matchRepos(m[1]!, this.#repoList())[0] : undefined;
      if (hit) this.#input = `@${hit.name} `;
    } else if (key.length === 1 && key >= " ") {
      this.#input += key;
    } else if (!key.startsWith("\x1b") && [...key].every(c => c >= " ")) {
      this.#input += key; // pasted text
    }
    this.#render();
  }

  #repoList(): Repo[] {
    if (!this.#repos) this.#repos = findRepos(this.#config.projects.length ? this.#config.projects : [this.#here]);
    return this.#repos;
  }

  async #startChat(line: string): Promise<void> {
    const target = parseTarget(line, this.#repoList(), this.#here);
    if ("error" in target) {
      this.#message = target.error;
      return this.#render();
    }
    try {
      const info = await this.#watch.request<SessionInfo>({
        op: "new",
        cwd: target.cwd,
        prompt: target.prompt,
        cols: process.stdout.columns,
        rows: process.stdout.rows,
        env: windowEnv(),
      });
      if (target.prompt) {
        // A first message was given: the chat works in the background, like dispatching from Claude Code's agent view.
        this.#message = `Started ${info.name}. It keeps working in the background; Enter opens it.`;
        const i = this.#sessions.findIndex(s => s.id === info.id);
        this.#selected = i === -1 ? this.#sessions.length : i;
        return this.#render();
      }
      await this.#attach(info.id);
    } catch (err) {
      this.#message = (err as Error).message;
      this.#render();
    }
  }

  async #kill(s: SessionInfo): Promise<void> {
    try {
      await this.#watch.request({ op: "kill", session: s.id });
      this.#message = s.state === "running" ? `Ending ${s.name}…` : "";
    } catch (err) {
      this.#message = (err as Error).message;
    }
    this.#render();
  }

  #render(): void {
    if (this.#mode === "attached" || this.#mode === "probe" || this.#mode === "busy" || this.#exiting) return;
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const lines: string[] = [];
    const running = this.#sessions.filter(s => s.state === "running").length;
    lines.push(bold(" omp-agents") + dim(`  ${running} running · ${this.#sessions.length} chats`));
    lines.push("");
    if (!this.#sessions.length) {
      lines.push(dim("  No chats yet. Press n to start one, or type @repo and a first message."));
    }
    const nameW = Math.min(24, Math.max(6, ...this.#sessions.map(s => s.name.length)));
    const waiting = this.#sessions.filter(s => s.state === "running" && s.activity === "blocked").length;
    if (waiting) lines[0] += magenta(`  ·  ${waiting} need${waiting === 1 ? "s" : ""} you`);
    this.#sessions.forEach((s, i) => {
      const look = statusLook(s);
      const num = i < 9 ? String(i + 1) : " ";
      const title = s.title && s.title !== s.name ? s.title : "";
      // A waiting or failed chat says what it waits on, or why it failed, in place of its title.
      const about = (s.activity === "blocked" || s.activity === "error") && s.detail ? s.detail : title;
      const open = s.attached ? dim(" [open]") : "";
      const plain = `${num}  ${s.name.padEnd(nameW)}  ${look.word.padEnd(10)} ${ago(s.lastOutputAt).padStart(4)}  `;
      const tail = truncate(`${about ? `${about}  ` : ""}${tildify(s.cwd)}`, Math.max(0, cols - plain.length - 6));
      let line = ` ${num}  ${look.paint(look.mark)} ${s.name.padEnd(nameW)}  ${look.paint(look.word.padEnd(10))} ${dim(ago(s.lastOutputAt).padStart(4))}  ${dim(tail)}${open}`;
      if (i === this.#selected) line = inverse(` ${num}  ${look.mark} ${plain.slice(3)}${tail}`.padEnd(cols - 1));
      lines.push(line);
    });
    const body = lines.slice(0, Math.max(3, rows - 4));
    while (body.length < rows - 4) body.push("");
    const footer: string[] = [];
    if (this.#mode === "input") {
      const m = /^@(\S*)$/.exec(this.#input);
      const hits = m ? matchRepos(m[1]!, this.#repoList()).slice(0, 6) : [];
      footer.push(hits.length ? dim(`  ${hits.map(r => r.name).join("  ")}`) : dim("  @repo first message  ·  a path  ·  or just a message for this folder"));
      footer.push(` ${bold("new chat ›")} ${this.#input}${inverse(" ")}`);
    } else {
      footer.push(this.#message ? ` ${this.#message}` : "");
      footer.push(dim(" enter/1-9 open · n new · x end · q quit (chats keep running) · in a chat: alt+0 or ctrl+\\ back, alt+1-9 switch"));
    }
    footer.unshift("");
    this.#out(`\x1b[H\x1b[2J${[...body, ...footer].map(l => truncateAnsi(l, cols)).join("\r\n")}`);
  }

  #resized(): void {
    if (this.#mode === "attached" && this.#attached) {
      this.#attached.conn.event({ ev: "resize", cols: process.stdout.columns, rows: process.stdout.rows });
    } else this.#render();
  }

  /** Open a chat in this window. One at a time: a second call while one is opening is ignored. */
  async #attach(ref: string): Promise<void> {
    if (this.#attached || this.#opening) return;
    this.#opening = true;
    try {
      await this.#open(ref);
    } finally {
      this.#opening = false;
    }
  }

  async #open(ref: string): Promise<void> {
    this.#mode = "busy";
    let conn: Connection;
    try {
      conn = await Connection.open(this.#paths.socket);
      await conn.request({ op: "hello", version: PROTOCOL_VERSION });
    } catch (err) {
      this.#mode = "list";
      this.#message = `could not open the chat: ${(err as Error).message}`;
      return this.#render();
    }
    const attached: Attached = {
      conn,
      session: undefined as unknown as SessionInfo,
      keys: new KeyParser(DEFAULT_KEYMAP),
      escTimer: null,
      leaveTimer: null,
    };
    this.#attached = attached;
    conn.onData = bytes => {
      if (this.#attached === attached) this.#out(bytes);
    };
    conn.onEvent = ev => {
      if (ev.ev === "detached") this.#finishAttach(attached, ev.reason, ev.reset);
    };
    conn.onClose = () => this.#finishAttach(attached, "closed", GENERIC_RESET);
    this.#out(ALT_OFF);
    this.#mode = "attached";
    try {
      attached.session = await conn.request<SessionInfo>({
        op: "attach",
        session: ref,
        cols: process.stdout.columns,
        rows: process.stdout.rows,
      });
    } catch (err) {
      this.#attached = null;
      conn.close();
      this.#mode = "list";
      this.#message = (err as Error).message;
      this.#out(ALT_ON);
      return this.#render();
    }
  }

  #attachedInput(bytes: Uint8Array): void {
    const a = this.#attached;
    if (!a || a.leaveTimer) return;
    if (a.escTimer) {
      clearTimeout(a.escTimer);
      a.escTimer = null;
    }
    for (const piece of a.keys.push(bytes)) {
      if (piece.kind === "bytes") a.conn.data(piece.bytes);
      else if (piece.action.kind === "leave") return this.#leave(a);
      else {
        const target = this.#sessions[piece.action.index - 1];
        if (target && target.id !== a.session?.id && target.state === "running") return this.#leave(a, target.id);
      }
    }
    if (a.keys.pending) {
      a.escTimer = setTimeout(() => {
        a.escTimer = null;
        for (const piece of a.keys.flush()) if (piece.kind === "bytes") a.conn.data(piece.bytes);
      }, ESC_WAIT_MS);
    }
  }

  #leave(a: Attached, next?: string): void {
    a.next = next;
    a.conn.event({ ev: "detach" });
    a.leaveTimer = setTimeout(() => this.#finishAttach(a, "requested", GENERIC_RESET), LEAVE_TIMEOUT_MS);
  }

  #finishAttach(a: Attached, reason: string, reset: string): void {
    if (this.#attached !== a) return;
    this.#attached = null;
    if (a.escTimer) clearTimeout(a.escTimer);
    if (a.leaveTimer) clearTimeout(a.leaveTimer);
    a.conn.onClose = () => {};
    a.conn.close();
    this.#out(reset);
    const name = a.session?.name ?? "the chat";
    this.#message =
      reason === "exited" ? `${name} ended.` : reason === "stolen" ? `${name} was opened in another window.` : reason === "closed" ? `Lost the connection to ${name}.` : "";
    if (this.#exiting) return;
    if (a.next) {
      void this.#attach(a.next);
      return;
    }
    this.#out(ALT_ON);
    this.#mode = "list";
    const i = this.#sessions.findIndex(s => s.id === a.session?.id);
    if (i !== -1) this.#selected = i;
    this.#render();
  }

  #quit(windowGone: boolean): void {
    if (this.#exiting) return;
    this.#exiting = true;
    if (!windowGone) {
      if (this.#attached) this.#out(GENERIC_RESET);
      this.#out(ALT_OFF);
      const running = this.#sessions.filter(s => s.state === "running").length;
      if (running) this.#out(`${running} chat${running === 1 ? "" : "s"} still running. Run omp-agents to get back to ${running === 1 ? "it" : "them"}.\n`);
      try {
        process.stdin.setRawMode(false);
      } catch {
        // stdin already gone
      }
    }
    this.#attached?.conn.close();
    this.#watch?.close();
    process.exit(0);
  }
}

/**
 * Split list-screen input into keys: escape sequences whole, other characters
 * one by one. Pass the window's long-lived decoder so a character split across
 * two reads comes out whole on the second.
 */
export function splitKeys(bytes: Uint8Array, decoder?: TextDecoder): string[] {
  const s = decoder ? decoder.decode(bytes, { stream: true }) : new TextDecoder().decode(bytes);
  const keys: string[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      const m = /^\x1b(\[[0-?]*[ -/]*[@-~]|O.|.)?/s.exec(s.slice(i));
      const len = m?.[0].length ?? 1;
      keys.push(s.slice(i, i + len));
      i += len;
    } else {
      const cp = s.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      keys.push(ch);
      i += ch.length;
    }
  }
  return keys;
}

function ago(t: number): string {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function tildify(p: string): string {
  const home = homedir();
  return p === home ? "~" : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

function truncate(s: string, n: number): string {
  if (n <= 0) return "";
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`;
}

/** Cut a line with colour codes to `cols` visible characters. */
function truncateAnsi(s: string, cols: number): string {
  let visible = 0;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (visible >= cols - 1) break;
    out += s[i];
    visible++;
  }
  return `${out}\x1b[0m`;
}

const sgr = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const bold = sgr("1");
const dim = sgr("2");
const inverse = sgr("7");
const red = sgr("31");
const green = sgr("32");
const yellow = sgr("33");
const magenta = sgr("35");
const cyan = sgr("36");

/** The mark, its colour and the word the list shows for a chat's state. */
function statusLook(s: SessionInfo): { mark: string; paint: (t: string) => string; word: string } {
  if (s.state === "exited") return { mark: "✕", paint: red, word: `ended${s.exitCode ? ` (${s.exitCode})` : ""}` };
  switch (s.activity) {
    case "blocked":
      return { mark: "▲", paint: magenta, word: "needs you" };
    case "working":
      return { mark: "●", paint: yellow, word: "working" };
    case "done":
      return { mark: "✓", paint: cyan, word: "done" };
    case "error":
      return { mark: "!", paint: red, word: "error" };
    default:
      return { mark: "○", paint: green, word: "idle" };
  }
}
