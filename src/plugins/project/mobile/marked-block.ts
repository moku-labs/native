/**
 * @file project plugin — one marker-delimited block in a generated Gradle file: written on the
 * first pass, replaced in place on every later one, so the rest of the file is left alone.
 */
import { lineEnding } from "./profile";

/** A block a patch owns: its marker lines, and its text for a line ending, markers included. */
export type MarkedBlock = {
  readonly start: string;
  readonly end: string;
  readonly render: (eol: string) => string;
};

/**
 * Puts a block into a file: replaced in place when a previous pass wrote one, else appended on
 * lines of its own.
 *
 * @param existing - The current file content.
 * @param block - The block to put.
 * @returns The content with exactly one such block.
 * @example
 * ```ts
 * placeBlock("a\n", { start: "// S", end: "// E", render: eol => ["// S", "b", "// E"].join(eol) });
 * // "a\n\n// S\nb\n// E\n"
 * ```
 */
export function placeBlock(existing: string, block: MarkedBlock): string {
  const eol = lineEnding(existing);
  const start = existing.indexOf(block.start);
  const end = existing.indexOf(block.end, start);

  // A previous pass wrote one: replace it in place.
  if (start !== -1 && end !== -1) {
    return `${existing.slice(0, start)}${block.render(eol)}${existing.slice(end + block.end.length)}`;
  }

  // First pass: append on lines of its own.
  const separator = existing.endsWith(eol) ? "" : eol;
  return `${existing}${separator}${eol}${block.render(eol)}${eol}`;
}
