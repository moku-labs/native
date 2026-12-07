import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { embedVendor } from "../../../generators/notification/embed";
import { VENDORED_FILES } from "../../../generators/notification/vendored";

/** The vendored crate in the repository, six levels above this file's directory. */
const VENDOR_ROOT = path.resolve(
  import.meta.dirname,
  "../../../../../../vendor/tauri-plugin-notification"
);

describe("embedVendor", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "moku-native-embed-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Writes `content` at `relative` below the temp root, creating the directories. */
  const put = async (relative: string, content: string) => {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content, "utf8");
  };

  it("matches the committed vendored.ts (bug: a vendor patch that was never re-embedded ships the old crate)", async () => {
    const embedded = await embedVendor(VENDOR_ROOT);

    expect(embedded).toEqual([...VENDORED_FILES]);
  });

  it("skips target/, Cargo.lock, Package.resolved, UPSTREAM.md, .tauri and dotfiles (bug: a local cargo or iOS build, or a note, leaks into every generated app)", async () => {
    await put("Cargo.toml", "[package]");
    await put("src/lib.rs", "lib");
    await put("target/debug/build/out.rs", "built");
    await put("Cargo.lock", "lock");
    await put("ios/Package.resolved", "{}");
    await put("UPSTREAM.md", "notes");
    await put(".tauri/cache.json", "{}");
    await put("android/.gitignore", "build");
    await put("android/target/x.txt", "nested target");

    const embedded = await embedVendor(root);

    expect(embedded.map(file => file.path)).toEqual(["Cargo.toml", "src/lib.rs"]);
  });

  it("returns POSIX paths sorted by path with the file text (bug: a Windows host embeds backslash paths, an unsorted list churns the generated file)", async () => {
    await put("b/two.txt", "two");
    await put("a/one.txt", "one\r\nline");
    await put("Z.txt", "z");

    const embedded = await embedVendor(root);

    expect(embedded).toEqual([
      { path: "Z.txt", content: "z" },
      { path: "a/one.txt", content: "one\r\nline" },
      { path: "b/two.txt", content: "two" }
    ]);
  });
});
