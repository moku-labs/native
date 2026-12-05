/**
 * The default seams of the build plugin's wider tests (R4-6). A test file that builds through
 * `createBuildApi`, `runCompileAndBundle` or a whole app without passing seams mocks
 * `realBuildSeams` with {@link fakeBuildSeams}, so no test can reach the real
 * `~/Library/Caches/moku-native` — another session may be building there. The probe sees no git,
 * so the shared cache stays off exactly as it did for temp project directories; the cache root
 * is a temp path that is never written. `rustc` is faked where it is spawned: the tauri mock's
 * `rustcVersion`, or the fake `spawnImpl` of an app.
 *
 * This module must not import `../seams`: it is loaded from inside the mock of that module.
 */
import { tmpdir } from "node:os";
import path from "node:path";
import type { BuildSeams, GitProbe } from "../types";

/** A cache root under the temp directory that nothing ever writes into. */
export const FAKE_CACHE_ROOT = path.join(tmpdir(), "moku-native-fake-cache-never-written");

/** A filesystem probe that sees nothing: no project directory has a git repository above it. */
const NO_GIT: GitProbe = {
  hasEntry: () => false,
  isDirectory: () => false,
  readText: () => undefined,
  realpath: target => target
};

/**
 * Builds the fake seams a test file's `realBuildSeams` mock returns.
 *
 * @returns Seams over a temp cache root, no git, every pid alive and an instant wait.
 */
export function fakeBuildSeams(): BuildSeams {
  return {
    sharedTarget: {
      cacheRoot: FAKE_CACHE_ROOT,
      home: path.join(tmpdir(), "moku-native-fake-home"),
      fs: NO_GIT,
      isAlive: () => true,
      processStartedAt: async () => undefined,
      now: () => Date.now(),
      sleep: async () => {},
      hostname: () => "test-host",
      pid: 4242,
      pollMs: 1
    }
  };
}
