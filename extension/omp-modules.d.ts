// The omp module the extension imports at run time. omp resolves it when it loads the extension;
// this repo does not depend on omp, so the shape the extension uses is declared here.
declare module "@oh-my-pi/pi-tui/driver/session" {
  /** Write a sequence to the terminal omp is drawing on. */
  export function writeTerminalSequence(data: string): void;
}
