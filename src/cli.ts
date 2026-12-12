#!/usr/bin/env bun
import pkg from "../package.json" with { type: "json" };
import { App, type StartAction } from "./app.ts";
import { connect } from "./client.ts";
import { runDaemon } from "./daemon.ts";
import { resolvePaths } from "./paths.ts";
import type { SessionInfo } from "./protocol.ts";

const HELP = `omp-agents ${pkg.version}: one screen for all your omp chats.

Usage:
  omp-agents                     open the list of chats
  omp-agents @repo [message]     start a chat in a repo below your projects folder
  omp-agents new [path] [msg]    start a chat in a folder (default: here)
  omp-agents attach <n|name>     open a chat directly
  omp-agents ls [--json]         print the chats
  omp-agents kill <n|name>       end a chat
  omp-agents stop                end every chat and stop the background service

In the list: type a message and press Enter to start a chat (begin with
@repo to pick a repo). Arrows move the highlight; Enter on an empty prompt
opens the highlighted chat; Alt+1..9 opens chat N; Ctrl+X ends one; Ctrl+C
quits (chats keep running). Inside a chat: Alt+0 or Ctrl+\\ goes back to the
list, Alt+1..9 switches to chat N.

Settings: ~/.config/omp-agents/config.json, for example
  { "command": ["omp"], "projects": ["~/code"] }
OMP_AGENTS_COMMAND overrides the command for one run.
`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const paths = resolvePaths();
  if (cmd === "daemon") {
    await runDaemon();
    return -1; // keep running
  }
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (cmd === "-v" || cmd === "--version") {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }
  if (cmd === "ls" || cmd === "list") {
    let sessions: SessionInfo[] = [];
    try {
      const conn = await connect(paths, false);
      sessions = await conn.request<SessionInfo[]>({ op: "list" });
      conn.close();
    } catch {
      sessions = [];
    }
    if (rest.includes("--json")) process.stdout.write(`${JSON.stringify(sessions, null, 2)}\n`);
    else if (!sessions.length) process.stdout.write("No chats.\n");
    else
      sessions.forEach((s, i) =>
        process.stdout.write(`${i + 1}\t${s.name}\t${s.state === "running" ? s.activity : "ended"}\t${s.cwd}\t${s.title}\n`),
      );
    return 0;
  }
  if (cmd === "kill" || cmd === "stop") {
    let conn;
    try {
      conn = await connect(paths, false);
    } catch {
      process.stdout.write("The omp-agents service is not running.\n");
      return cmd === "stop" ? 0 : 1;
    }
    try {
      if (cmd === "stop") await conn.request({ op: "shutdown" });
      else {
        if (!rest[0]) throw new Error("usage: omp-agents kill <n|name>");
        await conn.request({ op: "kill", session: rest[0] });
      }
    } finally {
      conn.close();
    }
    return 0;
  }
  let start: StartAction = { kind: "list" };
  if (cmd === "attach" || cmd === "a") {
    if (!rest[0]) throw new Error("usage: omp-agents attach <n|name>");
    start = { kind: "attach", ref: rest[0] };
  } else if (cmd === "new") start = { kind: "new", line: rest.join(" ") };
  else if (cmd?.startsWith("@")) start = { kind: "new", line: argv.join(" ") };
  else if (cmd !== undefined) throw new Error(`unknown command "${cmd}"; see omp-agents --help`);
  await new App(paths).run(start);
  return -1;
}

main(process.argv.slice(2)).then(
  code => {
    if (code >= 0) process.exit(code);
  },
  (err: Error) => {
    process.stderr.write(`omp-agents: ${err.message}\n`);
    process.exit(1);
  },
);
