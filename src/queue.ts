/**
 * Write-side buffering for sinks that may accept only part of a write
 * (Bun sockets and PTYs return the number of bytes taken).
 *
 * Bytes that do not fit are queued in order and sent when the sink says it
 * can take more, so frames never interleave or drop.
 */
export class WriteQueue {
  #queue: Uint8Array[] = [];
  #queued = 0;
  #write: (bytes: Uint8Array) => number;
  readonly limit: number;

  /** `write` returns how many bytes the sink took (negative means none). */
  constructor(write: (bytes: Uint8Array) => number, limit = 64 * 1024 * 1024) {
    this.#write = write;
    this.limit = limit;
  }

  get queued(): number {
    return this.#queued;
  }

  /** Returns false when the queue is over its limit and the caller should give up on this sink. */
  write(bytes: Uint8Array): boolean {
    if (bytes.length === 0) return true;
    if (this.#queue.length === 0) {
      const n = Math.max(0, this.#write(bytes));
      if (n >= bytes.length) return true;
      bytes = bytes.subarray(n);
    }
    this.#queue.push(bytes);
    this.#queued += bytes.length;
    return this.#queued <= this.limit;
  }

  /** Call when the sink can take more. */
  drain(): void {
    while (this.#queue.length) {
      const head = this.#queue[0]!;
      const n = Math.max(0, this.#write(head));
      this.#queued -= Math.min(n, head.length);
      if (n < head.length) {
        this.#queue[0] = head.subarray(n);
        return;
      }
      this.#queue.shift();
    }
  }

  clear(): void {
    this.#queue = [];
    this.#queued = 0;
  }
}
