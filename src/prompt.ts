/**
 * The list's one-line prompt: text and a cursor, edited with the usual
 * readline keys. Works on characters (code points), so a cursor never sits
 * inside an emoji.
 */
export class Prompt {
  #chars: string[] = [];
  #cursor = 0;

  get text(): string {
    return this.#chars.join("");
  }

  get empty(): boolean {
    return this.#chars.length === 0;
  }

  /** Cursor position, in characters from the start. */
  get cursor(): number {
    return this.#cursor;
  }

  get atEnd(): boolean {
    return this.#cursor === this.#chars.length;
  }

  /** The text split at the cursor. */
  get parts(): { before: string; at: string; after: string } {
    return {
      before: this.#chars.slice(0, this.#cursor).join(""),
      at: this.#chars[this.#cursor] ?? "",
      after: this.#chars.slice(this.#cursor + 1).join(""),
    };
  }

  set(text: string): void {
    this.#chars = [...text];
    this.#cursor = this.#chars.length;
  }

  clear(): void {
    this.#chars = [];
    this.#cursor = 0;
  }

  insert(text: string): void {
    const add = [...text];
    this.#chars.splice(this.#cursor, 0, ...add);
    this.#cursor += add.length;
  }

  backspace(): void {
    if (this.#cursor === 0) return;
    this.#chars.splice(this.#cursor - 1, 1);
    this.#cursor--;
  }

  deleteForward(): void {
    this.#chars.splice(this.#cursor, 1);
  }

  left(): void {
    this.#cursor = Math.max(0, this.#cursor - 1);
  }

  right(): void {
    this.#cursor = Math.min(this.#chars.length, this.#cursor + 1);
  }

  home(): void {
    this.#cursor = 0;
  }

  end(): void {
    this.#cursor = this.#chars.length;
  }

  /** Ctrl+U: delete from the start to the cursor. */
  killToStart(): void {
    this.#chars.splice(0, this.#cursor);
    this.#cursor = 0;
  }

  /** Ctrl+K: delete from the cursor to the end. */
  killToEnd(): void {
    this.#chars.splice(this.#cursor);
  }

  /** Ctrl+W: delete the word before the cursor, and the spaces after it. */
  killWord(): void {
    let i = this.#cursor;
    while (i > 0 && /\s/.test(this.#chars[i - 1]!)) i--;
    while (i > 0 && !/\s/.test(this.#chars[i - 1]!)) i--;
    this.#chars.splice(i, this.#cursor - i);
    this.#cursor = i;
  }
}
