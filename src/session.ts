import type { Subprocess, Terminal } from "bun";
import { ModeTracker } from "./modes.ts";
import type { SessionInfo } from "./protocol.ts";
import { WriteQueue } from "./queue.ts";
import { answerQuery, type TerminalReplies } from "./replies.ts";

/** The window currently showing a chat. */
export interface Viewer {
  output(bytes: Uint8Array): void;
  /** The chat no longer shows in this window; `reset` undoes the chat's terminal modes there. */
  detached(reason: "exited" | "stolen" | "requested", reset: string): void;
}

export interface SessionSpec {
  id: string;
  name: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

/** Output within this window counts as "working". */
const ACTIVE_MS = 1500;
/** Gap between the two halves of a same-size redraw nudge. Long enough for a chat to see two size changes. */
export const NUDGE_MS = Number(process.env.OMP_AGENTS_NUDGE_MS ?? 60);
const KILL_GRACE_MS = 3000;

/** One chat: a program in its own pseudo-terminal, shown in at most one window at a time. */
export class Session {
  readonly id: string;
  readonly name: string;
  readonly argv: string[];
  readonly cwd: string;
  readonly createdAt = Date.now();
  readonly tracker = new ModeTracker();
  readonly proc: Subprocess;
  cols: number;
  rows: number;
  state: "running" | "exited" = "running";
  exitCode: number | null = null;
  lastOutputAt = Date.now();
  #viewer: Viewer | null = null;
  #terminal: Terminal;
  #input: WriteQueue;
  #replies: () => TerminalReplies;
  #onChange: () => void;
  #nudge: ReturnType<typeof setTimeout> | null = null;
  #killing: Promise<void> | null = null;

  constructor(spec: SessionSpec, replies: () => TerminalReplies, onChange: () => void) {
    this.id = spec.id;
    this.name = spec.name;
    this.argv = spec.argv;
    this.cwd = spec.cwd;
    this.cols = spec.cols;
    this.rows = spec.rows;
    this.#replies = replies;
    this.#onChange = onChange;
    let terminal: Terminal | undefined;
    this.proc = Bun.spawn(spec.argv, {
      cwd: spec.cwd,
      env: spec.env,
      terminal: {
        cols: spec.cols,
        rows: spec.rows,
        name: spec.env.TERM || "xterm-256color",
        data: (_t, bytes) => this.#output(bytes),
        drain: () => this.#input.drain(),
      },
    });
    terminal = this.proc.terminal;
    if (!terminal) throw new Error("Bun did not give the chat a terminal");
    this.#terminal = terminal;
    this.#input = new WriteQueue(bytes => (this.#terminal.closed ? bytes.length : this.#terminal.write(bytes)));
    void this.proc.exited.then(code => this.#exited(code));
  }

  get attached(): boolean {
    return this.#viewer !== null;
  }

  info(): SessionInfo {
    return {
      id: this.id,
      name: this.name,
      title: this.tracker.title,
      cwd: this.cwd,
      argv: this.argv,
      pid: this.proc.pid,
      createdAt: this.createdAt,
      state: this.state,
      exitCode: this.exitCode,
      ...this.#activity(),
      lastOutputAt: this.lastOutputAt,
      attached: this.attached,
    };
  }

  #activity(): Pick<SessionInfo, "activity" | "detail" | "blockedOn"> {
    const reported = this.tracker.programStatus;
    if (this.state === "running" && reported) {
      return { activity: reported.state, ...(reported.msg ? { detail: reported.msg } : {}), ...(reported.kind ? { blockedOn: reported.kind } : {}) };
    }
    return { activity: this.state === "running" && Date.now() - this.lastOutputAt < ACTIVE_MS ? "working" : "idle" };
  }

  #output(bytes: Uint8Array): void {
    this.lastOutputAt = Date.now();
    const before = this.tracker.programStatus;
    const title = this.tracker.title;
    const queries = this.tracker.feed(bytes);
    // Status and title changes reach the list at once, not on the next tick.
    if (this.tracker.programStatus !== before || this.tracker.title !== title) this.#onChange();
    if (this.#viewer) {
      // The window answers the chat's queries itself.
      this.#viewer.output(bytes);
      return;
    }
    for (const q of queries) {
      const answer = answerQuery(q, this.#replies(), this.tracker, this.cols, this.rows);
      if (answer) this.write(new TextEncoder().encode(answer));
    }
  }

  /** Show this chat in a window: put the window in the chat's modes, then make the chat redraw at the window's size. */
  attach(viewer: Viewer, cols: number, rows: number): void {
    const previous = this.#viewer;
    if (previous && previous !== viewer) previous.detached("stolen", this.tracker.reset());
    this.#viewer = viewer;
    viewer.output(new TextEncoder().encode(`\x1b[H\x1b[2J${this.tracker.replay()}`));
    this.redraw(cols, rows);
    this.#onChange();
  }

  /** Make the chat repaint, at a new size or (same size) by a brief one-row shrink. */
  redraw(cols: number, rows: number): void {
    if (this.state !== "running") return;
    if (this.#nudge) clearTimeout(this.#nudge);
    if (cols !== this.cols || rows !== this.rows) {
      this.resize(cols, rows);
      return;
    }
    this.#setSize(cols, Math.max(1, rows - 1));
    this.#nudge = setTimeout(() => {
      this.#nudge = null;
      this.#setSize(cols, rows);
    }, NUDGE_MS);
  }

  detach(viewer: Viewer, reason: "requested" | "exited" = "requested"): void {
    if (this.#viewer !== viewer) return;
    this.#viewer = null;
    viewer.detached(reason, this.tracker.reset());
    this.#onChange();
  }

  /** Drop the viewer without telling it (its connection is already gone). */
  forget(viewer: Viewer): void {
    if (this.#viewer !== viewer) return;
    this.#viewer = null;
    this.#onChange();
  }

  write(bytes: Uint8Array): void {
    if (this.state === "running") this.#input.write(bytes);
  }

  resize(cols: number, rows: number): void {
    if (this.#nudge) {
      clearTimeout(this.#nudge);
      this.#nudge = null;
    }
    this.#setSize(cols, rows);
  }

  #setSize(cols: number, rows: number): void {
    if (this.state !== "running" || this.#terminal.closed) return;
    this.cols = cols;
    this.rows = rows;
    this.#terminal.resize(cols, rows);
  }

  /**
   * End the chat: SIGTERM to its whole process group, then SIGKILL to whatever
   * is left of the group after the grace period. The group is tracked apart
   * from the chat's own process, which can exit while a child it started
   * ignores the signal. Resolves once the group is gone or has had SIGKILL.
   */
  kill(): Promise<void> {
    if (this.#killing) return this.#killing;
    const group = this.proc.pid;
    if (this.state !== "running" && !groupAlive(group)) return Promise.resolve();
    signalGroup(group, "SIGTERM");
    this.#killing = (async () => {
      const deadline = Date.now() + KILL_GRACE_MS;
      while (Date.now() < deadline) {
        if (this.state !== "running" && !groupAlive(group)) return;
        await Bun.sleep(50);
      }
      if (this.state === "running" || groupAlive(group)) signalGroup(group, "SIGKILL");
    })();
    return this.#killing;
  }

  #exited(code: number | null): void {
    this.state = "exited";
    this.exitCode = code;
    if (this.#nudge) clearTimeout(this.#nudge);
    this.#input.clear();
    const viewer = this.#viewer;
    this.#viewer = null;
    if (viewer) viewer.detached("exited", this.tracker.reset());
    try {
      this.#terminal.close();
    } catch {
      // already closed
    }
    this.#onChange();
  }
}

/** Whether any process is left in the group the chat leads (its pid is the group id). */
function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}
