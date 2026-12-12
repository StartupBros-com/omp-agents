import type { Socket } from "bun";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ensurePrivateDir, type Paths } from "./paths.ts";
import {
  type ClientEvent,
  encodeData,
  encodeJson,
  FrameDecoder,
  PROTOCOL_VERSION,
  type Request,
  type Response,
  type ServerEvent,
} from "./protocol.ts";
import { WriteQueue } from "./queue.ts";

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type RequestBody = DistributiveOmit<Request, "id">;

/** One connection to the service. */
export class Connection {
  #socket: Socket<undefined>;
  #out: WriteQueue;
  #decoder = new FrameDecoder();
  #nextId = 1;
  #waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #closed = false;
  onEvent: (ev: ServerEvent) => void = () => {};
  onData: (bytes: Uint8Array) => void = () => {};
  onClose: () => void = () => {};

  private constructor(socket: Socket<undefined>) {
    this.#socket = socket;
    this.#out = new WriteQueue(bytes => socket.write(bytes));
  }

  static async open(path: string): Promise<Connection> {
    let conn: Connection | undefined;
    const socket = await Bun.connect({
      unix: path,
      socket: {
        data: (_s, data) => conn?.receiveFromSocket(data),
        drain: () => conn?.drainSocket(),
        close: () => conn?.endedSocket(),
        end: () => conn?.endedSocket(),
        error: () => conn?.endedSocket(),
      },
    });
    conn = new Connection(socket);
    return conn;
  }

  get closed(): boolean {
    return this.#closed;
  }

  request<T = unknown>(body: RequestBody): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("the omp-agents service closed the connection"));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      this.#waiting.set(id, { resolve: v => resolve(v as T), reject });
      this.#out.write(encodeJson({ ...body, id }));
    });
  }

  event(ev: ClientEvent): void {
    if (!this.#closed) this.#out.write(encodeJson(ev));
  }

  data(bytes: Uint8Array): void {
    if (!this.#closed && bytes.length) this.#out.write(encodeData(bytes));
  }

  close(): void {
    if (this.#closed) return;
    this.#socket.end();
    this.#ended();
  }

  /** @internal socket callbacks */
  drainSocket(): void {
    this.#out.drain();
  }

  /** @internal */
  endedSocket(): void {
    this.#ended();
  }

  /** @internal */
  receiveFromSocket(chunk: Uint8Array): void {
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch {
      this.close();
      return;
    }
    for (const f of frames) {
      if (f.kind === "data") {
        this.onData(f.bytes);
        continue;
      }
      const msg = f.msg as Partial<Response> & Partial<ServerEvent>;
      if (typeof msg.id === "number" && "ok" in msg) {
        const w = this.#waiting.get(msg.id);
        if (!w) continue;
        this.#waiting.delete(msg.id);
        if (msg.ok) w.resolve((msg as { result?: unknown }).result);
        else w.reject(new Error((msg as { error: string }).error));
      } else if (typeof msg.ev === "string") {
        this.onEvent(msg as ServerEvent);
      }
    }
  }

  #ended(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const w of this.#waiting.values()) w.reject(new Error("the omp-agents service closed the connection"));
    this.#waiting.clear();
    this.onClose();
  }
}

const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));

/** Start the service in its own session, detached from this window, so closing the window leaves it running. */
export function startDaemon(): void {
  const proc = Bun.spawn([process.execPath, CLI_PATH, "daemon"], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
    env: process.env,
  });
  proc.unref();
}

/** Connect to the service, starting it first if it is not running. */
export async function connect(paths: Paths, autostart = true): Promise<Connection> {
  ensurePrivateDir(paths.runtimeDir);
  const tryOpen = async () => {
    try {
      return await Connection.open(paths.socket);
    } catch {
      return undefined;
    }
  };
  let conn = existsSync(paths.socket) ? await tryOpen() : undefined;
  if (!conn) {
    if (!autostart) throw new Error("the omp-agents service is not running");
    startDaemon();
    // Long enough for a service that is still ending its chats to finish, and for the new one to start.
    const deadline = Date.now() + 10_000;
    while (!conn && Date.now() < deadline) {
      await Bun.sleep(40);
      if (existsSync(paths.socket)) conn = await tryOpen();
    }
    if (!conn) throw new Error(`the omp-agents service did not start; see ${paths.logFile}`);
  }
  const hello = await conn.request<{ version: number }>({ op: "hello", version: PROTOCOL_VERSION });
  if (hello.version !== PROTOCOL_VERSION) {
    conn.close();
    throw new Error(
      `the running omp-agents service speaks protocol ${hello.version}, this client ${PROTOCOL_VERSION}; run "omp-agents stop" and retry`,
    );
  }
  return conn;
}

/** Environment passed to new chats: this window's, as strings. */
export function windowEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return env;
}
