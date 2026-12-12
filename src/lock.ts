import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const LOCK_EX = 2;
const LOCK_NB = 4;

let flock: ((fd: number, op: number) => number) | undefined;

function libcFlock(): (fd: number, op: number) => number {
  if (!flock) {
    const lib = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    flock = (fd, op) => lib.symbols.flock(fd, op) as number;
  }
  return flock;
}

/**
 * Take an exclusive lock on `path` without waiting. Returns the open file
 * descriptor, which holds the lock until it is closed or this process exits
 * (the kernel releases it even after SIGKILL), or null if someone else holds it.
 */
export function tryLock(path: string): number | null {
  const fd = openSync(path, "a", 0o600);
  if (libcFlock()(fd, LOCK_EX | LOCK_NB) === 0) return fd;
  closeSync(fd);
  return null;
}
