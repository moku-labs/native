import { Buffer } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { zipNames } from "../../zip-names";
import { zipOf } from "../zip-fixture";

/** An archive whose directory length does not fit the plain format (ZIP64 keeps it elsewhere). */
const oversized = () => {
  const archive = zipOf(["index.html"]);
  archive.writeUInt32LE(0xff_ff_ff_ff, archive.length - 10);
  return archive;
};

/** An archive whose directory length stops three bytes before the end of its last entry. */
const shortened = () => {
  const archive = zipOf(["index.html"]);
  archive.writeUInt32LE(archive.readUInt32LE(archive.length - 10) - 3, archive.length - 10);
  return archive;
};

describe("zipNames", () => {
  let dir: string;
  let archive: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "moku-native-zip-"));
    archive = path.join(dir, "app.aab");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("reads every name past extra fields, comments and a non-Latin name (bug: the reader loses its place and a good build is refused)", async () => {
    const names = ["index.html", "звук/тап.mp3", "board/a.ktx2"];
    await writeFile(archive, zipOf(names, "signed by a store"));

    await expect(zipNames(archive)).resolves.toEqual(names);
  });

  it.each([
    ["no ZIP at all", Buffer.from("not an archive, only some text of a build log")],
    ["an empty file", Buffer.alloc(0)],
    ["an archive that lost its start", zipOf(["index.html", "a.webp"]).subarray(40)],
    ["an archive that lost a few bytes", zipOf(["index.html", "a.webp"]).subarray(10)],
    ["an archive whose last entry is cut", shortened()],
    ["an archive over 4 GB, whose end record is all ones", oversized()]
  ])("refuses %s by name (bug: a broken build passes, or dies with a bare range error)", async (_, bytes) => {
    await writeFile(archive, bytes);

    await expect(zipNames(archive)).rejects.toThrow(`[native] ${archive} is not a readable ZIP`);
  });
});
