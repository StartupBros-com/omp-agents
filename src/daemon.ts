import type { Socket } from "bun";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { loadConfig } from "./config.ts";
import { checkPrivateDir, type Paths, resolvePaths } from "./paths.ts";
import {
  type ClientEvent,
  encodeData,
  encodeJson,
  FrameDecoder,
  PROTOCOL_VERSION,
  type Request,
  type ServerEvent,
  type SessionInfo,
} from "./protocol.ts";
import { WriteQueue } from "./queue.ts";
import type { TerminalReplies } from "./replies.ts";
import { Session, type Viewer } from "./session.ts";

/** With no chats and no windows for this long, the service exits. */
const IDLE_EXIT_MS = Number(process.env.OMP_AGENTS_IDLE_EXIT_MS ?? 5 * 60 * 1000);
/** Environment variables that describe one window or multiplexer, not the user's shell; a chat should not inherit them. */
const WINDOW_ONLY_ENV = /^(OMP_AGENTS_|TMUX|TMUX_PANE|STY|WINDOWID|WEZTERM_PANE|WEZTERM_UNIX_SOCKET|KITTY_WINDOW_ID|KITTY_LISTEN_ON|ZELLIJ)/;

interface Conn {
  socket: Socket<Conn>;
  decoder: FrameDecoder;
  out: WriteQueue;
  watching: boolean;
  /** Set once the connection has become a window showing a chat. */
  viewer?: { session: Session; viewer: Viewer };
}

export class Daemon {
  readonly paths: Paths;
  readonly sessions = new Map<string, Session>();
  #conns = new Set<Conn>();
  #replies: TerminalReplies = {};
  #lastSignature = "";
  #idleSince = Date.now();
  #server: ReturnType<typeof Bun.listen<Conn>> | null = null;
  #ticker: ReturnType<typeof setInterval> | null = null;

  constructor(paths: Paths = resolvePaths()) {
    this.paths = paths;
  }

  log(msg: string): void {
    try {
      appendFileSync(this.paths.logFile, `${new Date().toISOString()} ${msg}\n`);
    } catch {
      // logging must never take the service down
    }
  }

  async start(): Promise<boolean> {
    mkdirSync(this.paths.runtimeDir, { recursive: true, mode: 0o700 });
    checkPrivateDir(this.paths.runtimeDir);
    mkdirSync(this.paths.stateDir, { recursive: true, mode: 0o700 });
    if (existsSync(this.paths.socket)) {
      if (await socketAnswers(this.paths.socket)) {
        return false; // another service is already running
      }
      unlinkSync(this.paths.socket);
    }
    try {
      this.#replies = JSON.parse(readFileSync(this.paths.terminalReplies, "utf8")) as TerminalReplies;
    } catch {
      this.#replies = {};
    }
    this.#server = Bun.listen<Conn>({
      unix: this.paths.socket,
      socket: {
        open: socket => this.#open(socket),
        data: (socket, data) => this.#data(socket.data, data),
        drain: socket => socket.data.out.drain(),
        close: socket => this.#close(socket.data),
        error: (socket, err) => {
          this.log(`socket error: ${err.message}`);
          this.#close(socket.data);
        },
      },
    });
    chmodSync(this.paths.socket, 0o600);
    this.#ticker = setInterval(() => this.#tick(), 1000);
    this.log(`started pid ${process.pid} on ${this.paths.socket}`);
    return true;
  }

  stop(): void {
    for (const s of this.sessions.values()) s.kill();
    if (this.#ticker) clearInterval(this.#ticker);
    this.#server?.stop(true);
    try {
      unlinkSync(this.paths.socket);
    } catch {
      // already gone
    }
    this.log("stopped");
  }

  #open(socket: Socket<Conn>): void {
    const conn: Conn = {
      socket,
      decoder: new FrameDecoder(),
      out: new WriteQueue(bytes => socket.write(bytes)),
      watching: false,
    };
    socket.data = conn;
    this.#conns.add(conn);
  }

  #close(conn: Conn | undefined): void {
    if (!conn || !this.#conns.has(conn)) return;
    this.#conns.delete(conn);
    if (conn.viewer) conn.viewer.session.forget(conn.viewer.viewer);
    conn.viewer = undefined;
    if (this.#conns.size === 0 && this.sessions.size === 0) this.#idleSince = Date.now();
  }

  #send(conn: Conn, bytes: Uint8Array): void {
    if (!conn.out.write(bytes)) {
      // The window stopped reading; drop it rather than buffer without end.
      this.log("dropping a connection that stopped reading");
      conn.socket.end();
      this.#close(conn);
    }
  }

  #json(conn: Conn, msg: unknown): void {
    this.#send(conn, encodeJson(msg));
  }

  #data(conn: Conn, chunk: Uint8Array): void {
    let frames;
    try {
      frames = conn.decoder.push(chunk);
    } catch (err) {
      this.log(`bad frame: ${(err as Error).message}`);
      conn.socket.end();
      this.#close(conn);
      return;
    }
    for (const f of frames) {
      if (f.kind === "data") {
        conn.viewer?.session.write(f.bytes);
        continue;
      }
      const msg = f.msg as Partial<Request> & Partial<ClientEvent>;
      if (conn.viewer && "ev" in msg) {
        this.#viewerEvent(conn, msg as ClientEvent);
        continue;
      }
      try {
        const result = this.#request(conn, msg as Request);
        if (result !== undefined || msg.op !== "attach") this.#json(conn, { id: msg.id, ok: true, result });
      } catch (err) {
        this.#json(conn, { id: msg.id, ok: false, error: (err as Error).message });
      }
    }
  }

  #viewerEvent(conn: Conn, ev: ClientEvent): void {
    const v = conn.viewer;
    if (!v) return;
    if (ev.ev === "resize") v.session.resize(clampSize(ev.cols, 80), clampSize(ev.rows, 24));
    else if (ev.ev === "detach") v.session.detach(v.viewer, "requested");
  }

  #request(conn: Conn, req: Request): unknown {
    switch (req.op) {
      case "hello":
        return { version: PROTOCOL_VERSION, pid: process.pid };
      case "list":
        return this.#infos();
      case "watch":
        conn.watching = true;
        this.#json(conn, { ev: "sessions", sessions: this.#infos() } satisfies ServerEvent);
        return true;
      case "new":
        return this.#new(req).info();
      case "kill": {
        const s = this.#find(req.session);
        if (s.state === "running") s.kill();
        else this.sessions.delete(s.id);
        this.#changed();
        return true;
      }
      case "attach": {
        const s = this.#find(req.session);
        if (s.state !== "running") throw new Error(`chat ${s.name} has ended`);
        this.#json(conn, { id: req.id, ok: true, result: s.info() });
        const viewer: Viewer = {
          output: bytes => this.#send(conn, encodeData(bytes)),
          detached: (reason, reset) => {
            if (conn.viewer?.viewer === viewer) conn.viewer = undefined;
            this.#json(conn, { ev: "detached", reason, reset } satisfies ServerEvent);
          },
        };
        conn.viewer = { session: s, viewer };
        s.attach(viewer, clampSize(req.cols, 80), clampSize(req.rows, 24));
        return undefined;
      }
      case "terminal-replies":
        this.#replies = { ...this.#replies, ...req.replies };
        try {
          writeFileSync(this.paths.terminalReplies, JSON.stringify(this.#replies, null, 1), { mode: 0o600 });
        } catch (err) {
          this.log(`could not save terminal replies: ${(err as Error).message}`);
        }
        return true;
      case "shutdown":
        setTimeout(() => {
          this.stop();
          process.exit(0);
        }, 50);
        return true;
      default:
        throw new Error(`unknown request ${(req as { op?: string }).op}`);
    }
  }

  #find(ref: string): Session {
    const exact = this.sessions.get(ref);
    if (exact) return exact;
    const list = [...this.sessions.values()];
    const n = Number(ref);
    if (Number.isInteger(n) && n >= 1 && n <= list.length) return list[n - 1]!;
    const byName = list.filter(s => s.name === ref);
    if (byName.length === 1) return byName[0]!;
    const byPrefix = list.filter(s => s.id.startsWith(ref));
    if (byPrefix.length === 1 && ref.length >= 3) return byPrefix[0]!;
    throw new Error(`no chat matches "${ref}"`);
  }

  #new(req: Extract<Request, { op: "new" }>): Session {
    const config = loadConfig(this.paths.configFile, req.env ?? process.env);
    const argv = req.argv?.length ? req.argv : [...config.command];
    if (req.prompt) argv.push(req.prompt);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.env ?? process.env)) {
      if (v !== undefined && !WINDOW_ONLY_ENV.test(k)) env[k] = v;
    }
    env.TERM ||= "xterm-256color";
    const id = newId(this.sessions);
    env.OMP_AGENTS_SESSION = id;
    const name = uniqueName(req.name || basename(req.cwd) || "chat", this.sessions);
    const session = new Session(
      { id, name, argv, cwd: req.cwd, env, cols: clampSize(req.cols, 80), rows: clampSize(req.rows, 24) },
      () => this.#replies,
      () => this.#changed(),
    );
    this.sessions.set(id, session);
    this.log(`new chat ${id} (${name}) in ${req.cwd}: ${argv[0]}`);
    this.#changed();
    return session;
  }

  #infos(): SessionInfo[] {
    return [...this.sessions.values()].map(s => s.info());
  }

  #changed(): void {
    const infos = this.#infos();
    this.#lastSignature = signature(infos);
    for (const c of this.#conns) if (c.watching) this.#json(c, { ev: "sessions", sessions: infos } satisfies ServerEvent);
  }

  #tick(): void {
    const infos = this.#infos();
    if (signature(infos) !== this.#lastSignature) this.#changed();
    const running = infos.some(s => s.state === "running");
    if (running || this.#conns.size > 0) this.#idleSince = Date.now();
    else if (Date.now() - this.#idleSince > IDLE_EXIT_MS) {
      this.log("idle with no chats and no windows; exiting");
      this.stop();
      process.exit(0);
    }
  }
}

function signature(infos: SessionInfo[]): string {
  return infos.map(s => `${s.id}:${s.state}:${s.activity}:${s.attached}:${s.title}`).join("|");
}

function clampSize(n: number | undefined, fallback: number): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 2) return fallback;
  return Math.min(Math.floor(n), 1000);
}

function newId(existing: Map<string, Session>): string {
  for (;;) {
    const id = crypto.randomUUID().slice(0, 8);
    if (!existing.has(id)) return id;
  }
}

function uniqueName(base: string, sessions: Map<string, Session>): string {
  const taken = new Set([...sessions.values()].map(s => s.name));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}#${n}`)) return `${base}#${n}`;
}

async function socketAnswers(path: string): Promise<boolean> {
  try {
    const sock = await Bun.connect({ unix: path, socket: { data() {} } });
    sock.end();
    return true;
  } catch {
    return false;
  }
}

/** Entry point for `omp-agents daemon`. */
export async function runDaemon(): Promise<void> {
  const daemon = new Daemon();
  if (!(await daemon.start())) process.exit(0);
  process.on("SIGHUP", () => {}); // never tied to a window
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      daemon.stop();
      process.exit(0);
    });
  }
}
