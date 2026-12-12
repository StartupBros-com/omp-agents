/**
 * A stand-in chat for the tests.
 *
 * - Records every byte it receives to $FIXTURE_LOG (hex, one chunk per line).
 * - Draws its screen ONLY when it gets a size change (SIGWINCH), so a window
 *   that attaches without a redraw shows nothing.
 * - Turns on bracketed paste and pushes kitty keyboard flags at start, so mode
 *   replay can be checked.
 * - Answers "ping" with "pong", "flood" with $FLOOD_BYTES of a known pattern,
 *   and "query" by asking its terminal for DA1.
 * - With $FIXTURE_LEAVE_ON_LEFT, answers Left with the leave signal, split in two.
 */
import { appendFileSync } from "node:fs";

const log = process.env.FIXTURE_LOG;
let draws = 0;
let typed = "";

function record(label: string, bytes: Uint8Array): void {
  if (!log) return;
  appendFileSync(log, `${label} ${Buffer.from(bytes).toString("hex")}\n`);
}

function draw(): void {
  draws++;
  process.stdout.write(`\x1b[H\x1b[2JSCREEN ${process.stdout.columns}x${process.stdout.rows} #${draws}\r\n`);
}

process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write("\x1b[?2004h\x1b[>1u\x1b]2;fixture title\x07");
if (process.env.FIXTURE_QUERY_ON_START) process.stdout.write("\x1b[c");
process.on("SIGWINCH", draw);
process.on("SIGHUP", () => process.exit(0));
if (log) appendFileSync(log, "ready\n");
// Window tests open a chat the moment it starts, before a size change can reach it, so they ask for a first draw.
if (process.env.FIXTURE_DRAW_ON_START) draw();

process.stdin.on("data", (chunk: Buffer) => {
  const bytes = new Uint8Array(chunk);
  record("in", bytes);
  typed = (typed + chunk.toString("latin1")).slice(-64);
  if (typed.endsWith("ping\r")) process.stdout.write("pong\r\n");
  if (typed.endsWith("flood\r")) {
    const total = Number(process.env.FLOOD_BYTES ?? 4 * 1024 * 1024);
    const block = Buffer.alloc(64 * 1024);
    for (let i = 0; i < block.length; i++) block[i] = 0x41 + (i % 26);
    let sent = 0;
    while (sent < total) {
      const n = Math.min(block.length, total - sent);
      process.stdout.write(block.subarray(0, n));
      sent += n;
    }
    process.stdout.write("FLOOD-END\r\n");
  }
  if (typed.endsWith("query\r")) process.stdout.write("\x1b[c");
  // What omp-agents' omp extension writes for Left on an empty prompt, split across two writes.
  if (process.env.FIXTURE_LEAVE_ON_LEFT && chunk.toString("latin1") === "\x1b[D") {
    process.stdout.write("\x1b_omp-agents:");
    setTimeout(() => process.stdout.write("leave\x1b\\"), 30);
  }
  // Status records the way omp writes them (OSC 7501), and a UTF-8 title.
  if (typed.endsWith("block\r")) {
    const msg = Buffer.from("Allow bash: ls -la").toString("base64");
    process.stdout.write(`\x1b]0;π café\x07\x1b]7501;state=blocked:kind=permission:app=omp:msg=${msg}\x1b\\`);
  }
  if (typed.endsWith("finish\r")) process.stdout.write("\x1b]7501;state=done:app=omp\x1b\\");
  if (typed.endsWith("exit\r")) process.exit(3);
});
