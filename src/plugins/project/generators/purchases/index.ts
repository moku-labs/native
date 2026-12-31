/**
 * @file project plugin generator — the `tauri-plugin-moku-purchases` crate tree under
 * `plugins/moku-purchases/`. Orchestration only: each file comes from its sibling module.
 */
import type { BuildProfile } from "../../../../config";
import type { Artifact, GeneratorInput } from "../types";
import { purchasesAndroidArtifacts } from "./android";
import { purchasesIosArtifacts } from "./ios";
import { purchasesRustArtifacts } from "./rust";

/**
 * Generates every file of the purchases plugin crate, under the `purchases` row's
 * `localCrate` directory, or nothing when `purchases` is not resolved for this target. The
 * crate has no page script: `__MOKU_NATIVE__.purchases` is the shell's, which is why
 * composing `purchases` composes the shell. The crate is the same for both platforms, the
 * Android module and the Swift package side by side. No file differs per profile today; the profile is
 * taken so the crate's signature stays the shell's.
 *
 * @param input - The generator input for this target, capabilities already resolved.
 * @param _profile - The build profile the crate is generated for (unused: no file depends on it).
 * @returns The crate's artifacts, paths relative to `projectDir`; empty without `purchases`.
 * @example
 * ```ts
 * generatePurchases({ global, target: "android", capabilities: [resolve("shell"), resolve("purchases")], profile: "store" }, "store")[0]?.path;
 * // "plugins/moku-purchases/Cargo.toml"
 * ```
 */
export function generatePurchases(input: GeneratorInput, _profile: BuildProfile): Artifact[] {
  const directory = input.capabilities.find(capability => capability.name === "purchases")
    ?.localCrate?.directory;
  if (directory === undefined) return [];

  const crate: Artifact[] = [
    ...purchasesRustArtifacts(),
    ...purchasesAndroidArtifacts(),
    ...purchasesIosArtifacts()
  ];
  return crate.map(artifact => ({
    path: `${directory}/${artifact.path}`,
    content: artifact.content
  }));
}
