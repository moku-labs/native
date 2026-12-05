import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { generateCargo } from "../../generators/cargo";
import { parseLocalCrates, readLocalCrates } from "../../local-crates";
import { resolve } from "../../registry";
import { generatorInputComposing } from "./generators/fixtures";

/** The generated Cargo.toml text for an explicit capability composition, from the real generator. */
const generatedManifest = (...args: Parameters<typeof generatorInputComposing>) =>
  generateCargo(generatorInputComposing(...args))[0]?.content ?? "";

describe("parseLocalCrates", () => {
  it("yields the app package first, then the path crates sorted (bug: the order moves with the registry, so the cargo clean argument list changes between builds)", () => {
    const manifest = generatedManifest("android", [resolve("purchases"), resolve("shell")]);

    expect(parseLocalCrates(manifest)).toEqual([
      "my-cool-app",
      "tauri-plugin-moku-purchases",
      "tauri-plugin-moku-shell"
    ]);
  });

  it("sorts the path crates whatever order the manifest lists them in (bug: the list follows file order, so two builds of one tree pass cargo clean different arguments)", () => {
    const manifest = [
      "[package]",
      'name = "zeta-app"',
      "",
      "[dependencies]",
      'b-crate = { path = "../b" }',
      'a-crate = { path = "../a" }',
      ""
    ].join("\n");

    expect(parseLocalCrates(manifest)).toEqual(["zeta-app", "a-crate", "b-crate"]);
  });

  it("never names a crates.io crate, a `tauri` or a build dependency (bug: cargo clean -p wipes a published crate that every copy shares)", () => {
    const manifest = generatedManifest("macos", [resolve("store"), resolve("shell")]);

    const packages = parseLocalCrates(manifest);

    expect(packages).toEqual(["my-cool-app", "tauri-plugin-moku-shell"]);
    expect(packages).not.toContain("tauri-plugin-store");
    expect(packages).not.toContain("tauri");
    expect(packages).not.toContain("tauri-build");
  });

  it("names only the app package for a manifest without local crates (bug: the app is dropped, so its own cached output is never cleaned)", () => {
    const manifest = generatedManifest("macos", [resolve("store")]);

    expect(parseLocalCrates(manifest)).toEqual(["my-cool-app"]);
  });

  it("reads path dependencies of the [dependencies] table only (bug: a path crate under [build-dependencies] or a target table counts as ours)", () => {
    const manifest = [
      "[package]",
      'name = "demo"',
      "",
      "[build-dependencies]",
      'helper = { path = "../helper" }',
      "",
      "[dependencies]",
      'local-a = { path = "../a" }',
      "",
      "[target.'cfg(target_os = \"ios\")'.dependencies]",
      'local-b = { path = "../b" }',
      "",
      "[profile.release]",
      'local-c = { path = "../c" }',
      ""
    ].join("\n");

    expect(parseLocalCrates(manifest)).toEqual(["demo", "local-a"]);
  });

  it("does not take a `name` or path from another table for the package (bug: [lib] name reported as the app package)", () => {
    const manifest = [
      "[lib]",
      'name = "not_the_package"',
      "",
      "[package]",
      'name = "real-package"',
      "",
      "[dependencies]",
      'serde = { version = "1", path-like = "x" }',
      ""
    ].join("\n");

    expect(parseLocalCrates(manifest)).toEqual(["real-package"]);
  });
});

describe("readLocalCrates", () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(path.join(tmpdir(), "moku-native-local-crates-"));
  });

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true });
  });

  it("reads <projectDir>/src-tauri/Cargo.toml and returns its absolute path (bug: a relative manifestPath breaks `cargo clean --manifest-path` from another cwd)", async () => {
    const manifestPath = path.join(projectDir, "src-tauri", "Cargo.toml");
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(
      manifestPath,
      generatedManifest("android", [resolve("purchases"), resolve("shell")]),
      "utf8"
    );

    const result = await readLocalCrates(projectDir);

    expect(result.manifestPath).toBe(manifestPath);
    expect(path.isAbsolute(result.manifestPath)).toBe(true);
    expect(result.packages).toEqual([
      "my-cool-app",
      "tauri-plugin-moku-purchases",
      "tauri-plugin-moku-shell"
    ]);
  });

  it("resolves a relative projectDir to an absolute manifest path", async () => {
    const relative = path.relative(process.cwd(), projectDir);
    await mkdir(path.join(projectDir, "src-tauri"), { recursive: true });
    await writeFile(
      path.join(projectDir, "src-tauri", "Cargo.toml"),
      '[package]\nname = "demo"\n',
      "utf8"
    );

    const result = await readLocalCrates(relative);

    expect(result.manifestPath).toBe(path.join(projectDir, "src-tauri", "Cargo.toml"));
  });

  it("throws the [native] error naming the path when codegen has not written the manifest (bug: a raw ENOENT without the way out)", async () => {
    const manifestPath = path.join(projectDir, "src-tauri", "Cargo.toml");

    await expect(readLocalCrates(projectDir)).rejects.toThrow(
      `[native] No generated Cargo.toml at "${manifestPath}".\n  Run the build again; codegen writes it.`
    );
  });
});
