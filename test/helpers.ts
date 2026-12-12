import type { Subprocess } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection } from "../src/client.ts";
import { resolvePaths, type Paths } from "../src/paths.ts";
import { PROTOCOL_VERSION } from "../src/protocol.ts";

export const ROOT = join(import.meta.dir, "..");
export const CLI = join(ROOT, "src", "cli.ts");
export const FIXTURE = join(ROOT, "test", "fixtures", "winch-app.ts");
export const BUN = process.execPath;

/** A private omp-agents home for one test: its own socket, state and fixture log. */
export class Sandbox {
  readonly dir = mkdtempSync(join(tmpdir(), "omp-agents-test-"));
  readonly paths: Paths;
  readonly fixtureLog = join(this.dir, "fixture.log");
  readonly env: Record<string, string>;
  #children: Subprocess[] = [];

  constructor(extraEnv: Record<string, string> = {}) {
    this.paths = resolvePaths({ OMP_AGENTS_HOME: this.dir });
    this.env = {
      ...(process.env as Record<string, string>),
      OMP_AGENTS_HOME: this.dir,
      OMP_AGENTS_COMMAND: `${BUN} ${FIXTURE}`,
      FIXTURE_LOG: this.fixtureLog,
      OMP_AGENTS_IDLE_EXIT_MS: "60000",
      ...extraEnv,
    };
  }

  /** Start the service directly (not through a window), as its own process. */
  async startDaemon(): Promise<Subprocess> {
    const proc = Bun.spawn([BUN, CLI, "daemon"], { env: this.env, stdio: ["ignore", "inherit", "inherit"], detached: true });
    this.#children.push(proc);
    await waitFor(async () => (await this.tryConnect()) !== undefined, 5000, "the service to start");
    return proc;
  }

  async tryConnect(): Promise<Connection | undefined> {
    try {
      const c = await Connection.open(this.paths.socket);
      await c.request({ op: "hello", version: PROTOCOL_VERSION });
      return c;
    } catch {
      return undefined;
    }
  }

  async connect(): Promise<Connection> {
    const c = await this.tryConnect();
    if (!c) throw new Error("could not connect to the test service");
    return c;
  }

  /** Wait until `count` fixture chats have started and set up their signal handlers. */
  async ready(count = 1): Promise<void> {
    await waitFor(
      () => {
        try {
          return readFileSync(this.fixtureLog, "utf8").split("\n").filter(l => l === "ready").length >= count;
        } catch {
          return false;
        }
      },
      8000,
      `${count} fixture chat(s) to start`,
    );
  }

  /** Byte chunks the fixture chat received, oldest first. */
  received(): Uint8Array {
    let text = "";
    try {
      text = readFileSync(this.fixtureLog, "utf8");
    } catch {
      return new Uint8Array();
    }
    const parts = text
      .split("\n")
      .filter(l => l.startsWith("in "))
      .map(l => Buffer.from(l.slice(3), "hex"));
    return new Uint8Array(Buffer.concat(parts));
  }

  async cleanup(): Promise<void> {
    try {
      const c = await this.tryConnect();
      if (c) {
        await c.request({ op: "shutdown" }).catch(() => {});
        c.close();
      }
    } catch {
      // nothing running
    }
    for (const p of this.#children) {
      try {
        p.kill("SIGKILL");
      } catch {
        // gone
      }
    }
    await Bun.sleep(100);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export async function waitFor(check: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(20);
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Collects bytes a connection or PTY outputs, as latin1 text for easy searching. */
export class Collector {
  text = "";
  bytes = 0;
  push = (b: Uint8Array) => {
    this.bytes += b.length;
    this.text += Buffer.from(b).toString("latin1");
  };
  /** A position in the output; pass it to `waitFor` to look only at what comes after. */
  mark(): number {
    return this.text.length;
  }

  async waitFor(needle: string | RegExp, ms = 5000, from = 0): Promise<void> {
    const seen = () => this.text.slice(from);
    try {
      await waitFor(() => (typeof needle === "string" ? seen().includes(needle) : needle.test(seen())), ms, `output ${JSON.stringify(String(needle))}`);
    } catch (err) {
      // Show what had arrived when the wait gave up, not when it began.
      throw new Error(`${(err as Error).message}; got ${JSON.stringify(seen().slice(-400))}`);
    }
  }
}

/** The real CLI running in a pseudo-terminal, as a user's window would run it. */
export class Window {
  readonly proc: Subprocess;
  readonly out = new Collector();

  constructor(args: string[], env: Record<string, string>, cols = 100, rows = 30) {
    this.proc = Bun.spawn([BUN, CLI, ...args], {
      env,
      terminal: { cols, rows, data: (_t, b) => this.out.push(b) },
    });
  }

  type(s: string | Uint8Array): void {
    this.proc.terminal!.write(s);
  }

  resize(cols: number, rows: number): void {
    this.proc.terminal!.resize(cols, rows);
  }

  /** Close the window the way a terminal tab does: the PTY goes away and the client gets SIGHUP. */
  close(): void {
    this.proc.terminal!.close();
  }
}
