import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Where the service keeps its socket, state and log. */
export interface Paths {
  /** Holds the control socket. Private to the user (0700). */
  runtimeDir: string;
  socket: string;
  /** Held locked by the running service for its whole life, so only one service owns the socket. */
  lock: string;
  /** Holds state that should outlive one service run: the cached terminal replies, the log. */
  stateDir: string;
  logFile: string;
  /** Replies the user's terminal gave to capability queries, reused for chats started with no window attached. */
  terminalReplies: string;
  configFile: string;
}

type Env = Record<string, string | undefined>;

export function resolvePaths(env: Env = process.env): Paths {
  const root = env.OMP_AGENTS_HOME;
  if (root) {
    return {
      runtimeDir: join(root, "run"),
      socket: join(root, "run", "daemon.sock"),
      lock: join(root, "run", "daemon.lock"),
      stateDir: join(root, "state"),
      logFile: join(root, "state", "daemon.log"),
      terminalReplies: join(root, "state", "terminal-replies.json"),
      configFile: join(root, "config.json"),
    };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const runtimeDir = env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, "omp-agents") : join(tmpdir(), `omp-agents-${uid}`);
  const stateDir = join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "omp-agents");
  const configDir = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "omp-agents");
  return {
    runtimeDir,
    socket: join(runtimeDir, "daemon.sock"),
    lock: join(runtimeDir, "daemon.lock"),
    stateDir,
    logFile: join(stateDir, "daemon.log"),
    terminalReplies: join(stateDir, "terminal-replies.json"),
    configFile: join(configDir, "config.json"),
  };
}

/**
 * Refuse a socket folder another user could reach. Anyone who can open the
 * socket can start programs as this user, so the folder must be ours and 0700.
 * `mkdir` with a mode leaves an existing folder as it was, hence the check.
 */
export function checkPrivateDir(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
  if (st.uid !== uid) throw new Error(`${dir} belongs to another user (uid ${st.uid}); refusing to use it`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkPrivateDir(dir);
}
