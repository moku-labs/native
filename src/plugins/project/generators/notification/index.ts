/**
 * @file project plugin generator — the vendored `tauri-plugin-notification` crate tree under
 * `plugins/notification/`: upstream 2.8.1 plus the moku patches (see `vendor/…/UPSTREAM.md`).
 * Orchestration only: the files are `VENDORED_FILES`, embedded from `vendor/` by
 * `scripts/vendor-notification.ts`. The Android small icon is binary and is written by the
 * project API, not here.
 */
import type { Artifact, GeneratorInput } from "../types";
import { VENDORED_FILES } from "./vendored";

/**
 * Generates every file of the notification plugin crate, under the `notification` row's
 * `localCrate` directory, or nothing when `notification` is not resolved for this target. The
 * same files go to every target: the crate is a cargo dependency of the app everywhere, and
 * only its Kotlin and Swift sides are specific to a platform.
 *
 * @param input - The generator input for this target, capabilities already resolved.
 * @returns The crate's artifacts, paths relative to `projectDir`; empty without `notification`.
 * @example
 * ```ts
 * generateNotification({ global, target: "ios", capabilities: [resolve("notification")], profile: "store" })[0]?.path;
 * // "plugins/notification/Cargo.toml"
 * ```
 */
export function generateNotification(input: GeneratorInput): Artifact[] {
  const directory = input.capabilities.find(capability => capability.name === "notification")
    ?.localCrate?.directory;
  if (directory === undefined) return [];

  return VENDORED_FILES.map(file => ({
    path: `${directory}/${file.path}`,
    content: file.content
  }));
}
