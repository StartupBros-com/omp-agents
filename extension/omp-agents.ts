/**
 * omp-agents' omp extension: a single Left on an empty prompt takes you back to the omp-agents list,
 * as Left does in Claude Code's agent view. omp-agents loads it into the chats it starts; it does
 * nothing in any other omp session.
 *
 * omp reads Left on an empty prompt itself (a double tap opens its Agent Hub) before an extension's
 * key handler sees it, and an extension cannot ask which view has focus. So the terminal-input
 * listener, which sees every key first, puts F20 (a key omp binds to nothing) in front of each Left.
 * The prompt's key handler receives that F20 only while the prompt has focus; there it checks that
 * the prompt is empty and the main chat is showing, then writes LEAVE_SIGNAL to the terminal for
 * the omp-agents window to act on. The Left itself always goes on to omp unchanged.
 *
 * No static imports: omp refuses to start when a trusted extension fails to load.
 */

/** The string the window looks for (src/leave.ts holds the same value). An APC string, which terminals ignore. */
export const LEAVE_SIGNAL = "\x1b_omp-agents:leave\x1b\\";
/** F20 in the legacy encoding: omp decodes it to key id "f20" and binds nothing to it. */
export const PROBE = "\x1b[34~";
/** A Left press: CSI D, CSI 1;1D, a kitty press report (CSI 1;1:1D) or SS3 D. Not releases, repeats or modified Left. */
export const LEFT = /^\x1b(?:\[(?:1;1(?::1)?)?D|OD)$/;

/** The slice of omp's extension API this file uses (omp's ExtensionAPI and ExtensionContext have more). */
export interface Ctx {
  hasUI?: boolean;
  ui?: {
    onTerminalInput?(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
    getEditorText?(): string;
    composer?: { addKeyHandler?(handler: (key: { id?: string }) => boolean): () => void };
  };
}
export interface Api {
  on(event: string, handler: (event: { agentId?: string } | undefined, ctx: Ctx) => unknown): void;
}

/** Bind the Left listener; `write` sends a string to the terminal (omp's writeTerminalSequence). */
export function leaveOnLeft(pi: Api, write: () => ((data: string) => void) | undefined): void {
  // The agent whose view is showing; undefined while the main chat is (omp's agent_view_changed).
  let viewAgent: string | undefined;
  let unbind: Array<() => void> = [];
  const release = () => {
    for (const off of unbind) {
      try {
        off();
      } catch {}
    }
    unbind = [];
  };
  const bind = (ctx: Ctx) => {
    release();
    const ui = ctx?.ui;
    if (!ctx?.hasUI || !ui?.onTerminalInput || !ui.composer?.addKeyHandler || !ui.getEditorText) return;
    try {
      unbind.push(ui.onTerminalInput(data => (LEFT.test(data) ? { data: PROBE + data } : undefined)));
      unbind.push(
        ui.composer.addKeyHandler(key => {
          if (key?.id !== "f20") return false;
          try {
            if (viewAgent === undefined && ui.getEditorText!().trim() === "") write()?.(LEAVE_SIGNAL);
          } catch {}
          return true; // the probe is ours either way; the Left behind it goes on to omp
        }),
      );
    } catch {
      release();
    }
  };
  pi.on("agent_view_changed", event => {
    viewAgent = event?.agentId;
  });
  pi.on("session_start", (_event, ctx) => bind(ctx));
  // omp drops terminal-input listeners on /new and /resume.
  pi.on("session_switch", (_event, ctx) => {
    viewAgent = undefined;
    bind(ctx);
  });
  pi.on("session_shutdown", () => release());
}

export default function ompAgents(pi: Api): void {
  if (!process.env.OMP_AGENTS_SESSION) return;
  let write: ((data: string) => void) | undefined;
  // omp's own terminal writer: the TUI redirects process.stdout while it runs.
  import("@oh-my-pi/pi-tui/driver/session").then(
    m => {
      if (typeof m.writeTerminalSequence === "function") write = m.writeTerminalSequence;
    },
    () => {},
  );
  leaveOnLeft(pi, () => write);
}
