import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { type Config, loadConfig } from "./config.ts";
import { Connection, connect, windowEnv } from "./client.ts";
import { DEFAULT_KEYMAP, ESC_WAIT_MS, KeyParser } from "./keys.ts";
import { chatArgv, LeaveScanner } from "./leave.ts";
import { ListInput, listKey } from "./listkeys.ts";
import { GENERIC_RESET } from "./modes.ts";
import { type Paths, resolvePaths } from "./paths.ts";
import { Prompt } from "./prompt.ts";
import { PROTOCOL_VERSION, type ServerEvent, type SessionInfo } from "./protocol.ts";
import { findRepos, matchRepos, namesPlace, parseTarget, type Repo } from "./repos.ts";
import { PROBE_QUERIES, ReplyCollector } from "./replies.ts";

/** The list's screen: the alternate screen, cursor hidden, and bracketed paste so a pasted line break is not Enter. */
const ALT_ON = "\x1b[?1049h\x1b[?25l\x1b[?2004h";
const ALT_OFF = "\x1b[?2004l\x1b[?25h\x1b[?1049l";
const PROBE_TIMEOUT_MS = 500;
/** If the service does not confirm a leave within this time, the window resets itself. */
const LEAVE_TIMEOUT_MS = 700;
/** A message for the current folder needs this many characters, so a stray key and Enter start nothing (as in Claude Code). */
const MIN_PROMPT = 4;
/** A second Ctrl+X within this time ends a running chat. */
const KILL_CONFIRM_MS = 2000;
/** Repo suggestions shown while completing `@repo`. */
const MAX_HITS = 8;
const HINTS = " ↑↓ select · enter open · alt+1-9 open · ctrl+x end · ctrl+c quit (chats keep running) · in a chat: alt+0 or ctrl+\\ back";

export type StartAction = { kind: "list" } | { kind: "attach"; ref: string } | { kind: "new"; line: string };

interface Attached {
  conn: Connection;
  session: SessionInfo;
  keys: KeyParser;
  /** Watches the chat's output for the leave signal (Left on an empty omp prompt). */
  scan: LeaveScanner;
  escTimer: ReturnType<typeof setTimeout> | null;
  leaveTimer: ReturnType<typeof setTimeout> | null;
  /** Chat to open once this one is left (Alt+N from inside a chat). */
  next?: string;
}

type Mode = "probe" | "list" | "attached" | "busy";

export class App {
  #paths: Paths;
  #config: Config;
  #here = process.cwd();
  #watch!: Connection;
  #sessions: SessionInfo[] = [];
  #selected = 0;
  /** The highlighted chat, by id: the highlight stays on it when rows move. */
  #selectedId: string | null = null;
  /** First chat row shown, when there are more chats than fit. */
  #scroll = 0;
  #mode: Mode = "busy";
  #prompt = new Prompt();
  /** The highlighted repo suggestion while completing `@repo`. */
  #pick = 0;
  /** Inside a bracketed paste: line breaks are text, not Enter. */
  #pasting = false;
  #message = "";
  /** A first Ctrl+X on a running chat: which chat, and the timer that forgets it. */
  #killArm: { id: string; message: string; timer: ReturnType<typeof setTimeout> } | null = null;
  #keys = new ListInput();
  #keysTimer: ReturnType<typeof setTimeout> | null = null;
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
      const i = this.#selectedId ? this.#sessions.findIndex(s => s.id === this.#selectedId) : -1;
      this.#select(i === -1 ? this.#selected : i);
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
        if (this.#keysTimer) {
          clearTimeout(this.#keysTimer);
          this.#keysTimer = null;
        }
        this.#runKeys(this.#keys.push(bytes));
        // Half a key (an arrow's ESC without its `[B`) waits briefly for the rest; alone, it is the Esc key.
        if (this.#keys.pending && this.#mode === "list") {
          this.#keysTimer = setTimeout(() => {
            this.#keysTimer = null;
            if (this.#mode === "list") this.#runKeys(this.#keys.flush());
            else this.#keys.drop();
          }, ESC_WAIT_MS);
        }
    }
  }

  #runKeys(keys: string[]): void {
    for (const key of keys) {
      // A key that opened a chat ends the list's turn; the rest of this read is dropped, not run as more list keys.
      if (this.#opening || this.#attached || this.#exiting) break;
      this.#listKey(key);
    }
    if (this.#opening || this.#attached) {
      this.#keys.drop();
      this.#pasting = false;
    }
    this.#render();
  }

  /**
   * One key on the list. Like Claude Code's agent view: typing fills the prompt,
   * the arrows move the highlight whether or not something is typed, and Enter
   * starts a chat from the prompt or, when it is empty, opens the highlighted one.
   */
  #listKey(key: string): void {
    const k = listKey(key);
    if (!k) return;
    if (this.#pasting) {
      if ("text" in k) this.#type(k.text);
      else if (k.name === "paste-end") this.#pasting = false;
      else if (k.name === "enter" || k.name === "tab") this.#type(" ");
      return;
    }
    if (!("name" in k && k.name === "ctrl-x")) this.#disarmKill();
    if ("text" in k) return this.#type(k.text);
    const n = this.#sessions.length;
    const comp = this.#completion();
    const cycle = (step: number) => {
      if (comp && comp.hits.length > 1) this.#pick = (this.#pick + step + comp.hits.length) % comp.hits.length;
      else if (n) this.#select((this.#selected + step + n) % n);
    };
    switch (k.name) {
      case "paste-start":
        this.#pasting = true;
        return;
      case "enter":
        return this.#enter();
      case "tab":
        if (comp?.hits.length) this.#accept(comp.hits);
        return;
      case "shift-tab":
        if (comp?.hits.length) this.#pick = (this.#pick - 1 + comp.hits.length) % comp.hits.length;
        return;
      case "up":
        return cycle(-1);
      case "down":
        return cycle(1);
      case "pageup":
        return this.#select(this.#selected - this.#chatRows());
      case "pagedown":
        return this.#select(this.#selected + this.#chatRows());
      case "home":
        return this.#select(0);
      case "end":
        return this.#select(n - 1);
      case "right":
        if (!this.#prompt.empty) return this.#prompt.right();
        if (n) void this.#attach(this.#sessions[this.#selected]!.id);
        return;
      case "left":
        return this.#prompt.left();
      case "ctrl-a":
        return this.#prompt.home();
      case "ctrl-e":
        return this.#prompt.end();
      case "backspace":
        return this.#edit(() => this.#prompt.backspace());
      case "delete":
        return this.#edit(() => this.#prompt.deleteForward());
      case "ctrl-u":
        return this.#edit(() => this.#prompt.killToStart());
      case "ctrl-k":
        return this.#edit(() => this.#prompt.killToEnd());
      case "ctrl-w":
        return this.#edit(() => this.#prompt.killWord());
      case "ctrl-x":
        return this.#ctrlX();
      case "esc":
        if (this.#prompt.empty) this.#message = "";
        else this.#edit(() => this.#prompt.clear());
        return;
      case "ctrl-c":
        if (this.#prompt.empty) return this.#quit(false);
        return this.#edit(() => this.#prompt.clear());
      case "ctrl-d":
        if (this.#prompt.empty) return this.#quit(false);
        return this.#edit(() => this.#prompt.deleteForward());
      default: {
        const alt = /^alt-([1-9])$/.exec(k.name);
        if (!alt) return;
        const i = Number(alt[1]) - 1;
        if (i < n) void this.#attach(this.#sessions[i]!.id);
      }
    }
  }

  #type(text: string): void {
    if (this.#message && this.#prompt.empty) this.#message = "";
    this.#edit(() => this.#prompt.insert(text));
  }

  #edit(change: () => void): void {
    change();
    this.#pick = 0;
  }

  /** Repo suggestions while the prompt is `@` and part of a name, with the cursor at its end. */
  #completion(): { query: string; hits: Repo[] } | null {
    if (!this.#prompt.atEnd) return null;
    const m = /^@(\S*)$/.exec(this.#prompt.text);
    if (!m) return null;
    return { query: m[1]!, hits: matchRepos(m[1]!, this.#repoList()).slice(0, MAX_HITS) };
  }

  #accept(hits: Repo[]): void {
    const hit = hits[Math.min(this.#pick, hits.length - 1)]!;
    this.#prompt.set(`@${hit.name} `);
    this.#pick = 0;
  }

  #enter(): void {
    const comp = this.#completion();
    if (comp?.hits.length) {
      const hit = comp.hits[Math.min(this.#pick, comp.hits.length - 1)]!;
      // A partly typed or different name: Enter takes the highlighted suggestion. The exact name starts a chat there.
      if (hit.name.toLowerCase() !== comp.query.toLowerCase()) return this.#accept(comp.hits);
    }
    const line = this.#prompt.text.trim();
    if (!line) {
      if (this.#sessions.length) void this.#attach(this.#sessions[this.#selected]!.id);
      return;
    }
    if (!namesPlace(line) && [...line].length < MIN_PROMPT) {
      this.#message = `Type at least ${MIN_PROMPT} characters to start a chat.`;
      return;
    }
    const target = parseTarget(line, this.#repoList(), this.#here);
    if ("error" in target) {
      // The line stays, to be fixed.
      this.#message = target.error;
      return;
    }
    this.#edit(() => this.#prompt.clear());
    this.#message = "";
    void this.#startChat(line);
  }

  /** Ctrl+X ends the highlighted chat: at once if it already ended, on a second press within 2 s if it is running. */
  #ctrlX(): void {
    const s = this.#sessions[this.#selected];
    if (!s) return;
    if (s.state !== "running" || this.#killArm?.id === s.id) {
      this.#disarmKill();
      void this.#kill(s);
      return;
    }
    this.#disarmKill();
    const message = `Press ctrl+x again to end ${s.name}.`;
    const timer = setTimeout(() => {
      if (this.#killArm?.timer !== timer) return;
      this.#disarmKill();
      this.#render();
    }, KILL_CONFIRM_MS);
    this.#killArm = { id: s.id, message, timer };
    this.#message = message;
  }

  #disarmKill(): void {
    const arm = this.#killArm;
    if (!arm) return;
    clearTimeout(arm.timer);
    this.#killArm = null;
    if (this.#message === arm.message) this.#message = "";
  }

  /** Highlight row `i`, kept within the list. */
  #select(i: number): void {
    const n = this.#sessions.length;
    this.#selected = n ? Math.max(0, Math.min(n - 1, i)) : 0;
    this.#selectedId = n ? this.#sessions[this.#selected]!.id : null;
  }

  /** How many chat rows fit on the screen: all but the title, a blank line and the four-line footer. */
  #chatRows(): number {
    return Math.max(1, (process.stdout.rows || 24) - 6);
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
        argv: chatArgv(this.#config.command, this.#config.extensionFlag),
        prompt: target.prompt,
        cols: process.stdout.columns,
        rows: process.stdout.rows,
        env: windowEnv(),
      });
      if (target.prompt) {
        // A first message was given: the chat works in the background, like dispatching from Claude Code's agent view.
        this.#message = `Started ${info.name}. It keeps working in the background; Enter opens it.`;
        // Highlight the new chat now if the list already has it, or when the list update brings it.
        this.#selectedId = info.id;
        const i = this.#sessions.findIndex(s => s.id === info.id);
        if (i !== -1) this.#selected = i;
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
      lines.push(dim("  No chats yet. Type a message and press Enter to start one; begin with @repo to pick a folder."));
    }
    const nameW = Math.min(24, Math.max(6, ...this.#sessions.map(s => s.name.length)));
    const waiting = this.#sessions.filter(s => s.state === "running" && s.activity === "blocked").length;
    if (waiting) lines[0] += magenta(`  ·  ${waiting} need${waiting === 1 ? "s" : ""} you`);
    // Keep the highlighted row on screen when there are more chats than rows.
    const fit = this.#chatRows();
    if (this.#selected < this.#scroll) this.#scroll = this.#selected;
    if (this.#selected >= this.#scroll + fit) this.#scroll = this.#selected - fit + 1;
    this.#scroll = Math.max(0, Math.min(this.#scroll, Math.max(0, this.#sessions.length - fit)));
    this.#sessions.forEach((s, i) => {
      if (i < this.#scroll || i >= this.#scroll + fit) return;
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
    const footer = ["", this.#infoLine(), this.#promptLine(cols), dim(HINTS)];
    this.#out(`\x1b[H\x1b[2J${[...body, ...footer].map(l => truncateAnsi(l, cols)).join("\r\n")}`);
  }

  /** Above the prompt: a message, or the repos matching `@…` with the highlighted one marked. */
  #infoLine(): string {
    if (this.#message) return ` ${this.#message}`;
    const comp = this.#completion();
    if (!comp) return "";
    if (!comp.hits.length) return dim(`  no repo matches @${comp.query}`);
    const pick = Math.min(this.#pick, comp.hits.length - 1);
    return `  ${comp.hits.map((r, i) => (i === pick ? inverse(` ${r.name} `) : dim(` ${r.name} `))).join(" ")}  ${dim("↑↓ choose · tab take")}`;
  }

  /** The prompt with its cursor; long text scrolls so the cursor stays in view. */
  #promptLine(cols: number): string {
    const mark = bold("›");
    if (this.#prompt.empty) return ` ${mark} ${inverse(" ")}${dim(" type a message to start a chat · @repo picks a folder")}`;
    const chars = [...this.#prompt.text];
    const cursor = this.#prompt.cursor;
    const room = Math.max(10, cols - 5);
    const start = cursor >= room ? cursor - room + 1 : 0;
    const view = chars.slice(start, start + room);
    const at = cursor - start;
    return ` ${mark} ${view.slice(0, at).join("")}${inverse(view[at] ?? " ")}${view.slice(at + 1).join("")}`;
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
      scan: new LeaveScanner(),
      escTimer: null,
      leaveTimer: null,
    };
    this.#attached = attached;
    conn.onData = bytes => {
      if (this.#attached !== attached) return;
      const { bytes: show, leave } = attached.scan.push(bytes);
      if (show.length) this.#out(show);
      if (leave && !attached.leaveTimer) this.#leave(attached);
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
    if (i !== -1) this.#select(i);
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
