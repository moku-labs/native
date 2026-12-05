import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cacheRootFor, realGitProbe } from "../../seams";
import { gameOf } from "../../shared-target";
import {
  createProjectDir,
  createRepo,
  createSandbox,
  createWorktree,
  type Sandbox
} from "./shared-fixtures";

describe("gameOf (B2: the game key is the git common directory)", () => {
  let sandbox: Sandbox;

  beforeEach(async () => {
    sandbox = await createSandbox();
  });

  afterEach(async () => {
    await sandbox.dispose();
  });

  it("a worktree with a RELATIVE commondir gets the key of the main checkout (bug: every copy compiles its own cache)", async () => {
    const main = await createRepo(sandbox, "memory_missing");
    const copy = await createWorktree(sandbox, main, "memory_missing-copy", "relative");

    const fromMain = gameOf(await createProjectDir(main), realGitProbe, sandbox.home);
    const fromCopy = gameOf(await createProjectDir(copy), realGitProbe, sandbox.home);

    expect(fromMain?.key).toMatch(/^memory-missing-[0-9a-f]{12}$/);
    expect(fromCopy?.key).toBe(fromMain?.key);
    expect(fromCopy?.projectDir).not.toBe(fromMain?.projectDir);
  });

  it("a worktree with an ABSOLUTE commondir gets the same key (bug: git versions that write absolute paths split the cache)", async () => {
    const main = await createRepo(sandbox, "memory_missing");
    const copy = await createWorktree(sandbox, main, "copy-abs", "absolute");

    expect(gameOf(await createProjectDir(copy), realGitProbe, sandbox.home)?.key).toBe(
      gameOf(await createProjectDir(main), realGitProbe, sandbox.home)?.key
    );
  });

  it("two repositories get different keys even with the same folder name (bug: two games share a cache)", async () => {
    const first = await createRepo(sandbox, "game");
    const nested = path.join(sandbox.root, "other");
    await mkdir(nested);
    const second = path.join(nested, "game");
    await mkdir(path.join(second, ".git"), { recursive: true });

    const firstKey = gameOf(await createProjectDir(first), realGitProbe, sandbox.home)?.key;
    const secondKey = gameOf(await createProjectDir(second), realGitProbe, sandbox.home)?.key;

    expect(firstKey).toBeDefined();
    expect(secondKey).not.toBe(firstKey);
  });

  it("a project directory that does not exist yet still finds its repository (bug: the very first build gets no key)", async () => {
    const main = await createRepo(sandbox, "game");

    const game = gameOf(path.join(main, ".moku", "tauri"), realGitProbe, sandbox.home);

    expect(game?.key).toMatch(/^game-[0-9a-f]{12}$/);
  });

  it("a project directory reached through a symlink resolves to the real checkout's key", async () => {
    const main = await createRepo(sandbox, "game");
    const link = path.join(sandbox.root, "link-to-game");
    await symlink(main, link);

    expect(gameOf(path.join(link, ".moku", "tauri"), realGitProbe, sandbox.home)?.key).toBe(
      gameOf(path.join(main, ".moku", "tauri"), realGitProbe, sandbox.home)?.key
    );
  });

  it.each([
    ["Memory_Missing!!", "memory-missing"],
    ["--A  B--", "a-b"],
    ["***", "game"],
    ["x".repeat(60), "x".repeat(40)]
  ])("the slug of folder %j is %j (bug: an unusable cache directory name)", async (folder, slug) => {
    const main = await createRepo(sandbox, folder);

    expect(gameOf(main, realGitProbe, sandbox.home)?.key.startsWith(`${slug}-`)).toBe(true);
  });

  it("no .git above the project directory → no key", async () => {
    const lonely = path.join(sandbox.root, "lonely");
    await mkdir(lonely);

    expect(gameOf(lonely, realGitProbe, sandbox.home)).toBeUndefined();
  });

  it("the walk stops before the home directory (bug: a dotfiles repo in $HOME makes every project one game)", async () => {
    await mkdir(path.join(sandbox.home, ".git"));
    const project = path.join(sandbox.home, "projects", "app");
    await mkdir(project, { recursive: true });

    expect(gameOf(project, realGitProbe, sandbox.home)).toBeUndefined();
  });

  it.each([
    ["not a gitdir line", "garbage\n"],
    ["an empty gitdir", "gitdir:\n"],
    ["a gitdir that is not there", "gitdir: /nowhere/at/all\n"]
  ])("a .git file with %s → no key", async (_name, content) => {
    const broken = path.join(sandbox.root, "broken");
    await mkdir(broken);
    await writeFile(path.join(broken, ".git"), content, "utf8");

    expect(gameOf(broken, realGitProbe, sandbox.home)).toBeUndefined();
  });

  it("a worktree whose main repository is gone → no key", async () => {
    const main = await createRepo(sandbox, "game");
    const copy = await createWorktree(sandbox, main, "copy", "absolute");
    await writeFile(
      path.join(main, ".git", "worktrees", "copy", "commondir"),
      "/definitely/not/here\n",
      "utf8"
    );

    expect(gameOf(copy, realGitProbe, sandbox.home)).toBeUndefined();
  });

  it("a .git file without a commondir (a submodule) keys on its own git directory", async () => {
    const main = await createRepo(sandbox, "super");
    const gitDirectory = path.join(main, ".git", "modules", "sub");
    await mkdir(gitDirectory, { recursive: true });
    const submodule = path.join(main, "sub");
    await mkdir(submodule);
    await writeFile(path.join(submodule, ".git"), "gitdir: ../.git/modules/sub\n", "utf8");

    const game = gameOf(submodule, realGitProbe, sandbox.home);

    expect(game?.key).toMatch(/^modules-[0-9a-f]{12}$/);
  });
});

describe("cacheRootFor (B1: where the cache lives per platform)", () => {
  it("darwin → <home>/Library/Caches/moku-native", () => {
    expect(cacheRootFor("darwin", "/Users/ann", undefined)).toBe(
      "/Users/ann/Library/Caches/moku-native"
    );
  });

  it("linux with an absolute XDG_CACHE_HOME → under it", () => {
    expect(cacheRootFor("linux", "/home/ann", "/var/cache/ann")).toBe("/var/cache/ann/moku-native");
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["relative", "cache"]
  ])("linux with an %s XDG_CACHE_HOME → <home>/.cache/moku-native (bug: a relative cache path scatters caches per cwd)", (_name, xdg) => {
    expect(cacheRootFor("linux", "/home/ann", xdg)).toBe("/home/ann/.cache/moku-native");
  });

  it("any other platform has no shared cache", () => {
    expect(cacheRootFor("win32", String.raw`C:\Users\ann`, undefined)).toBeUndefined();
  });
});
