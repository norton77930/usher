// Text Usher shows that came from outside it (a path, a command, a Session name), made safe to
// show. A module of its own so that `usher code`'s start-up checks (cli.ts) can use it without
// loading the terminal interface's code.

/**
 * `text` with every control character other than a line break, and every bidi control (the
 * embeddings, overrides and isolates U+202A-U+202E and U+2066-U+2069, and the left and right marks
 * U+200E and U+200F), shown as an escape, so a command, path or name cannot hide part of itself,
 * read in another order or redraw the screen while it is being asked about or shown.
 */
export function visible(text: string): string {
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => (c === "\t" ? "\\t" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
}
