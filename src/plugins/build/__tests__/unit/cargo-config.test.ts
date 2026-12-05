import { describe, expect, it } from "vitest";
import { declaresTargetDirectory } from "../../cargo-config";

describe("declaresTargetDirectory (R4-3: a cargo config that chooses its own target directory)", () => {
  it.each([
    ["a [build] table", '[build]\ntarget-dir = "/t"\n'],
    ["a dotted key at the top", 'build.target-dir = "/t"\n'],
    [
      "a key further down the [build] table, indented, with a comment",
      "[build]\njobs = 4\n\n  target-dir='/t'  # mine\n"
    ],
    ["a quoted key in a spaced header", '[ build ]\n"target-dir" = "/t"\n'],
    ["an inline build table", 'build = { jobs = 2, target-dir = "/t" }\n'],
    ["CRLF line ends", '[build]\r\ntarget-dir = "/t"\r\n']
  ])("%s → true (bug: the person's target-dir is overridden by ours)", (_label, text) => {
    expect(declaresTargetDirectory(text)).toBe(true);
  });

  it.each([
    ["no build table", '[env]\nRUST_LOG = "info"\n'],
    ["build.target, not target-dir", '[build]\ntarget = "aarch64-linux-android"\n'],
    ["a commented-out key", '[build]\n# target-dir = "/t"\n'],
    ["target-dir in another table after [build]", '[build]\njobs = 1\n[env]\ntarget-dir = "/t"\n'],
    [
      "a deeper dotted key in another table",
      '[target.aarch64-apple-ios]\nbuild.target-dir = "/t"\n'
    ],
    ["an empty file", ""]
  ])("%s → false (bug: an unrelated cargo config turns the shared cache off)", (_label, text) => {
    expect(declaresTargetDirectory(text)).toBe(false);
  });
});
