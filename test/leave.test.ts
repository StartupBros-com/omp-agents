import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ompAgents, { type Api, type Ctx, LEAVE_SIGNAL as EXTENSION_SIGNAL, leaveOnLeft, PROBE } from "../extension/omp-agents.ts";
import { loadConfig } from "../src/config.ts";
import { latin1Encode } from "../src/escapes.ts";
import { chatArgv, EXTENSION_PATH, LEAVE_SIGNAL, LeaveScanner } from "../src/leave.ts";

const text = (b: Uint8Array) => Buffer.from(b).toString("latin1");

/** Push `pieces` through one scanner; return everything shown and how many signals were seen. */
function scan(pieces: string[]): { shown: string; leaves: number } {
  const s = new LeaveScanner();
  let shown = "";
  let leaves = 0;
  for (const p of pieces) {
    const r = s.push(latin1Encode(p));
    shown += text(r.bytes);
    if (r.leave) leaves++;
  }
  return { shown, leaves };
}

describe("leave signal", () => {
  test("the window and the extension agree on the signal", () => {
    expect(LEAVE_SIGNAL).toBe(EXTENSION_SIGNAL);
  });

  test("is found and removed at every split, and in single bytes", () => {
    const stream = `before\x1b[1m${LEAVE_SIGNAL}after\x1b[0m`;
    for (let cut = 0; cut <= stream.length; cut++) {
      expect(scan([stream.slice(0, cut), stream.slice(cut)])).toEqual({ shown: "before\x1b[1mafter\x1b[0m", leaves: 1 });
    }
    expect(scan([...stream])).toEqual({ shown: "before\x1b[1mafter\x1b[0m", leaves: 1 });
  });

  test("two signals in one read are both removed", () => {
    expect(scan([`a${LEAVE_SIGNAL}b${LEAVE_SIGNAL}c`])).toEqual({ shown: "abc", leaves: 1 });
  });

  test("other escape strings, and a signal that never finishes, pass through unchanged", () => {
    const other = "\x1b_omp-agents:other\x1b\\\x1b_Gq=1\x1b\\\x1b]0;title\x07";
    expect(scan([other])).toEqual({ shown: other, leaves: 0 });
    // A held partial signal comes out with the next read once it can no longer be one.
    expect(scan(["x\x1b_omp-agents:le", "ft"])).toEqual({ shown: "x\x1b_omp-agents:left", leaves: 0 });
  });

  test("output with no ESC is passed on as the same bytes", () => {
    const s = new LeaveScanner();
    const chunk = latin1Encode("plain text\r\n");
    expect(s.push(chunk).bytes).toBe(chunk);
  });
});

describe("chat command", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const config = (body: unknown, env: Record<string, string> = {}) => {
    dir = mkdtempSync(join(tmpdir(), "omp-agents-config-"));
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify(body));
    return loadConfig(file, env);
  };

  test("omp itself gets -e and the extension; another command gets nothing unless told", () => {
    expect(chatArgv(["omp"], undefined)).toEqual(["omp", "-e", EXTENSION_PATH]);
    expect(chatArgv(["/usr/local/bin/omp", "--model", "x"], undefined)).toEqual(["/usr/local/bin/omp", "--model", "x", "-e", EXTENSION_PATH]);
    expect(chatArgv(["my-omp-launcher"], undefined)).toEqual(["my-omp-launcher"]);
    expect(chatArgv(["my-omp-launcher"], "--trusted-extension")).toEqual(["my-omp-launcher", "--trusted-extension", EXTENSION_PATH]);
    expect(chatArgv(["omp"], false)).toEqual(["omp"]);
    expect(chatArgv(["omp"], undefined, "/no/such/extension.ts")).toEqual(["omp"]);
  });

  test("extensionFlag is read from the settings and checked", () => {
    expect(config({ command: ["launcher"], extensionFlag: "--trusted-extension" }).extensionFlag).toBe("--trusted-extension");
    expect(config({ command: ["omp"], extensionFlag: false }).extensionFlag).toBe(false);
    expect(config({ command: ["omp"] }).extensionFlag).toBeUndefined();
    expect(() => config({ extensionFlag: "--trusted" })).toThrow(/extensionFlag/);
  });

  test("a command from OMP_AGENTS_COMMAND ignores the flag set for the configured command", () => {
    const c = config({ command: ["launcher"], extensionFlag: "--trusted-extension" }, { OMP_AGENTS_COMMAND: "omp" });
    expect(c.command).toEqual(["omp"]);
    expect(chatArgv(c.command, c.extensionFlag)).toEqual(["omp", "-e", EXTENSION_PATH]);
  });

  test("the extension file is where chatArgv looks for it", async () => {
    expect(await Bun.file(EXTENSION_PATH).exists()).toBe(true);
  });
});

/** A stand-in for the part of omp's extension API the extension uses. */
class FakeOmp {
  handlers = new Map<string, (event: { agentId?: string } | undefined, ctx: Ctx) => unknown>();
  input: Array<(data: string) => { data?: string } | undefined> = [];
  keys: Array<(key: { id?: string }) => boolean> = [];
  prompt = "";
  written: string[] = [];
  api: Api = { on: (event, handler) => void this.handlers.set(event, handler) };
  ctx: Ctx = {
    hasUI: true,
    ui: {
      onTerminalInput: h => {
        this.input.push(h);
        return () => (this.input = this.input.filter(x => x !== h));
      },
      getEditorText: () => this.prompt,
      composer: {
        addKeyHandler: h => {
          this.keys.push(h);
          return () => (this.keys = this.keys.filter(x => x !== h));
        },
      },
    },
  };
  emit(event: string, payload?: { agentId?: string }): void {
    this.handlers.get(event)?.(payload, this.ctx);
  }
  /** What the terminal-input listeners pass on for `data`. */
  type(data: string): string {
    let out = data;
    for (const h of this.input) out = h(out)?.data ?? out;
    return out;
  }
  /** The prompt has focus and gets a key: returns whether a handler took it. */
  promptKey(id: string): boolean {
    return this.keys.some(h => h({ id }));
  }
  /** One Left at the prompt: the listener's probe, then (if the prompt has focus) the probe reaches the prompt. */
  left(promptHasFocus = true): void {
    const passed = this.type("\x1b[D");
    expect(passed).toBe(`${PROBE}\x1b[D`);
    if (promptHasFocus) expect(this.promptKey("f20")).toBe(true);
  }
}

describe("omp extension", () => {
  const start = () => {
    const omp = new FakeOmp();
    leaveOnLeft(omp.api, () => data => omp.written.push(data));
    omp.emit("session_start");
    return omp;
  };

  test("Left on an empty prompt writes the signal; the Left still goes on to omp", () => {
    const omp = start();
    omp.left();
    expect(omp.written).toEqual([EXTENSION_SIGNAL]);
  });

  test("every encoding of a Left press gets the probe; other keys and modified Left do not", () => {
    const omp = start();
    for (const left of ["\x1b[D", "\x1bOD", "\x1b[1;1D", "\x1b[1;1:1D"]) expect(omp.type(left)).toBe(PROBE + left);
    for (const other of ["\x1b[C", "\x1b[1;2D", "\x1b[1;5D", "\x1b[1;1:3D", "a", "\x1b[200~x\x1b[201~"]) expect(omp.type(other)).toBe(other);
  });

  test("no signal with text in the prompt, with a subagent's view showing, or when the prompt does not have focus", () => {
    const omp = start();
    omp.prompt = "draft";
    omp.left();
    omp.prompt = "  ";
    omp.emit("agent_view_changed", { agentId: "0-Explore" });
    omp.left();
    omp.emit("agent_view_changed", { agentId: undefined });
    omp.left(false);
    expect(omp.written).toEqual([]);
    omp.left();
    expect(omp.written).toEqual([EXTENSION_SIGNAL]);
  });

  test("other keys at the prompt are left to omp", () => {
    const omp = start();
    expect(omp.promptKey("left")).toBe(false);
    expect(omp.promptKey("enter")).toBe(false);
  });

  test("binds again after /new or /resume, once, and lets go at shutdown", () => {
    const omp = start();
    omp.emit("session_switch");
    expect(omp.input.length).toBe(1);
    expect(omp.keys.length).toBe(1);
    omp.emit("session_shutdown");
    expect(omp.input.length).toBe(0);
    expect(omp.keys.length).toBe(0);
  });

  test("a session without a UI (print mode, subagents) gets nothing", () => {
    const omp = new FakeOmp();
    omp.ctx.hasUI = false;
    leaveOnLeft(omp.api, () => data => omp.written.push(data));
    omp.emit("session_start");
    expect(omp.input.length).toBe(0);
    expect(omp.keys.length).toBe(0);
  });

  test("outside omp-agents (no OMP_AGENTS_SESSION) it registers nothing", () => {
    const saved = process.env.OMP_AGENTS_SESSION;
    delete process.env.OMP_AGENTS_SESSION;
    try {
      const omp = new FakeOmp();
      ompAgents(omp.api);
      expect(omp.handlers.size).toBe(0);
    } finally {
      if (saved !== undefined) process.env.OMP_AGENTS_SESSION = saved;
    }
  });
});
