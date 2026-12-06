import { visible } from "../formatters/printable.js";

/**
 * Escapes control and bidirectional reordering characters via `visible()`, collapses line
 * breaks and tabs into single spaces, and trims outer whitespace for safe single-line output.
 */
export function sanitizeSingleLine(text: string): string {
  return visible(text).replace(/[\n\t\u2028\u2029]+/g, " ").trim();
}
