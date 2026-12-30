/**
 * @file build plugin — the file names inside a ZIP archive (an `.aab` or `.apk`), read from its
 * central directory alone: a store bundle is hundreds of megabytes, its directory a few hundred
 * kilobytes, and Node has no ZIP reader of its own.
 */
import { Buffer } from "node:buffer";
import type { FileHandle } from "node:fs/promises";
import { open } from "node:fs/promises";

/** The record that ends every ZIP: its signature, and its length without the comment. */
const END_SIGNATURE = 0x06_05_4b_50;
const END_LENGTH = 22;

/** The longest archive comment the format allows, which may follow the end record. */
const LONGEST_COMMENT = 0xff_ff;

/** One central directory entry: its signature, and its length without the variable fields. */
const ENTRY_SIGNATURE = 0x02_01_4b_50;
const ENTRY_LENGTH = 46;

/**
 * Reads a slice of the archive.
 *
 * @param file - The open archive.
 * @param position - Where the slice starts.
 * @param length - How many bytes to read.
 * @returns The bytes, fewer when the file ends earlier.
 */
async function readSlice(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/**
 * Finds the central directory through the end record, searched backwards from the file's end.
 *
 * @param file - The open archive.
 * @returns Where the directory starts and how long it is; undefined when there is no end record.
 */
async function locateDirectory(
  file: FileHandle
): Promise<{ offset: number; length: number } | undefined> {
  const { size } = await file.stat();
  const tailStart = Math.max(0, size - END_LENGTH - LONGEST_COMMENT);
  const tail = await readSlice(file, tailStart, size - tailStart);

  for (let at = tail.length - END_LENGTH; at >= 0; at -= 1) {
    if (tail.readUInt32LE(at) !== END_SIGNATURE) continue;
    return { length: tail.readUInt32LE(at + 12), offset: tail.readUInt32LE(at + 16) };
  }
  return undefined;
}

/**
 * Splits a central directory into its entry names.
 *
 * @param directory - The directory's bytes.
 * @returns The names; undefined when an entry is damaged or cut off.
 */
function entryNames(directory: Buffer): string[] | undefined {
  const names: string[] = [];
  let at = 0;
  while (at < directory.length) {
    if (at + ENTRY_LENGTH > directory.length) return undefined;
    if (directory.readUInt32LE(at) !== ENTRY_SIGNATURE) return undefined;

    // The name follows the fixed part; the extra field and the comment follow the name.
    const nameLength = directory.readUInt16LE(at + 28);
    const rest = directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
    const nameStart = at + ENTRY_LENGTH;
    const next = nameStart + nameLength + rest;
    if (next > directory.length) return undefined;
    names.push(directory.toString("utf8", nameStart, nameStart + nameLength));
    at = next;
  }
  return names;
}

/**
 * Lists the names of every entry in a ZIP archive.
 *
 * @param archive - The path of the archive.
 * @returns The entry names, `/`-separated, directories included when the archive lists them.
 * @throws {Error} `[native]` when the file is not a readable ZIP archive: no end record, or a
 *   directory that is cut off or damaged. A ZIP64 archive (over 4 GB) reads as damaged; Google
 *   Play takes none that big.
 * @example
 * ```ts
 * await zipNames("/repo/app-universal-release.apk"); // ["AndroidManifest.xml", "assets/web/index.html", …]
 * ```
 */
export async function zipNames(archive: string): Promise<string[]> {
  const file = await open(archive);
  try {
    const place = await locateDirectory(file);
    const { size } = await file.stat();
    const inside = place !== undefined && place.offset + place.length <= size;
    const names = inside
      ? entryNames(await readSlice(file, place.offset, place.length))
      : undefined;
    if (names !== undefined) return names;
  } finally {
    await file.close();
  }

  throw new Error(
    `[native] ${archive} is not a readable ZIP archive, so its files cannot be checked.\n  Build again; if it repeats, run \`native doctor\` to diagnose the build output.`
  );
}
