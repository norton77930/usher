// A pi-tui terminal for tests (InteractiveModeOptions.terminal): records what the interface writes
// and lets a test type keys. No pseudo-terminal; the screen is read as plain text.
import type { InteractiveModeOptions } from "@earendil-works/pi-coding-agent";

type Terminal = NonNullable<InteractiveModeOptions["terminal"]>;

// CSI, OSC and single-character escapes: removed to get the text that was written.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]/g;

export const KEY = { enter: "\r", down: "\x1b[B", up: "\x1b[A", escape: "\x1b", altM: "\x1bm" };

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ScriptedTerminal implements Terminal {
  private onInput?: (data: string) => void;
  private raw = "";
  readonly columns = 140;
  readonly rows = 50;

  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
  }
  stop(): void {}
  restoreOnExit(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.raw += data;
  }
  get kittyProtocolActive(): boolean {
    return false;
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}

  /** Everything written so far, escapes removed. */
  text(): string {
    return this.raw.replace(ANSI, "");
  }
  /** A position in text(), to look only at what is written after it. */
  mark(): number {
    return this.text().length;
  }
  /** Whether text written since `since` holds `what`. */
  shows(what: string, since = 0): boolean {
    return this.text().slice(since).includes(what);
  }
  async waitFor(what: string, since = 0, ms = 30_000): Promise<void> {
    const until = Date.now() + ms;
    while (!this.shows(what, since)) {
      if (Date.now() > until) throw new Error(`the screen never showed ${JSON.stringify(what)}; last written:\n${this.text().slice(since).slice(-1500)}`);
      await sleep(25);
    }
  }
  /** Each key as one input, as the terminal's input buffer would pass it. */
  async keys(...sequence: string[]): Promise<void> {
    if (!this.onInput) throw new Error("the terminal was not started");
    for (const key of sequence) {
      this.onInput(key);
      await sleep(20);
    }
  }
  async submit(text: string): Promise<void> {
    for (const ch of text) await this.keys(ch);
    await this.keys(KEY.enter);
  }
  /**
   * A slash command: while its completions are shown, the first Enter only takes the selected one;
   * the second sends it (an Enter on an empty editor does nothing).
   */
  async command(text: string): Promise<void> {
    await this.submit(text);
    await sleep(300);
    await this.keys(KEY.enter);
  }
}
