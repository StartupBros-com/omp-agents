/**
 * The leave signal: what omp-agents' omp extension (extension/omp-agents.ts) writes to the terminal
 * when you press Left on an empty prompt. The window looks for it in the chat's output, keeps it
 * off your terminal, and leaves the chat as Alt+0 does.
 *
 * The window, not the service, looks for it, so a new window works with a service an older
 * omp-agents started (the service passes chat output through unchanged).
 */
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

/** An APC string, which terminals ignore. extension/omp-agents.ts holds the same value. */
export const LEAVE_SIGNAL = "\x1b_omp-agents:leave\x1b\\";
const SIGNAL = Buffer.from(LEAVE_SIGNAL, "latin1");
const ESC = 0x1b;

/** Finds and removes the leave signal in a chat's output, however the output is split into reads. */
export class LeaveScanner {
  /** The end of the last read, when it could be the start of a signal; held back until the next read. */
  #held: Buffer = Buffer.alloc(0);

  /** The bytes to show (every whole signal removed, a possible partial one held back) and whether a signal was seen. */
  push(chunk: Uint8Array): { bytes: Uint8Array; leave: boolean } {
    const incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (this.#held.length === 0 && incoming.indexOf(ESC) === -1) return { bytes: chunk, leave: false };
    let buf = this.#held.length ? Buffer.concat([this.#held, incoming]) : incoming;
    this.#held = Buffer.alloc(0);
    let leave = false;
    let at = buf.indexOf(SIGNAL);
    if (at !== -1) {
      const parts: Buffer[] = [];
      let from = 0;
      while (at !== -1) {
        parts.push(buf.subarray(from, at));
        from = at + SIGNAL.length;
        leave = true;
        at = buf.indexOf(SIGNAL, from);
      }
      parts.push(buf.subarray(from));
      buf = Buffer.concat(parts);
    }
    const keep = partialSignalAtEnd(buf);
    if (keep) {
      this.#held = Buffer.from(buf.subarray(buf.length - keep));
      buf = buf.subarray(0, buf.length - keep);
    }
    return { bytes: buf, leave };
  }
}

/** How many bytes at the end of `buf` are the start of the signal (0 if none). */
function partialSignalAtEnd(buf: Buffer): number {
  for (let k = Math.min(SIGNAL.length - 1, buf.length); k > 0; k--) {
    if (buf[buf.length - k] === ESC && buf.subarray(buf.length - k).equals(SIGNAL.subarray(0, k))) return k;
  }
  return 0;
}

/** The extension file new chats load. */
export const EXTENSION_PATH = fileURLToPath(new URL("../extension/omp-agents.ts", import.meta.url));

/** How a chat command loads the extension: `-e` for omp itself; a launcher may need `--trusted-extension`; false for none. */
export type ExtensionFlag = "-e" | "--extension" | "--trusted-extension" | false;

/**
 * The command line for a new chat: the configured command plus the flag that loads the extension.
 * With no flag set, only a command that runs omp itself gets `-e`: a launcher may already pass
 * `--trusted-extension`, which omp refuses to combine with `-e`.
 */
export function chatArgv(command: string[], flag: ExtensionFlag | undefined, extension = EXTENSION_PATH): string[] {
  const use = flag ?? (basename(command[0] ?? "") === "omp" ? "-e" : false);
  if (!use || !existsSync(extension)) return [...command];
  return [...command, use, extension];
}
