// biome-ignore-all assist/source/organizeImports: grouped export sections (Framework API → Plugins → Helpers → Types) are house style (D-010)
/**
 * @file `@moku-labs/native` — node-only native packager framework for Moku (Tauri 2).
 *
 * The package root exports the bound {@link createApp} factory (the Layer-3 entry point),
 * {@link createPlugin} for consumer plugins, every plugin instance, the `hostTargets`
 * helper, the `TauriError` class, and the framework types. Composing an app generates a
 * gitignored Tauri project, codegens the permission surface (`capabilities`, `Info.plist`,
 * `AndroidManifest.xml`) from the composed `@moku-labs/system` plugins, and runs
 * `tauri build`.
 *
 * `createApp(options?)` boots a fully-typed, synchronous app. The framework defaults —
 * core `[logPlugin, envPlugin]` plus `[projectPlugin, tauriPlugin, buildPlugin,
 * doctorPlugin, cliPlugin]` — are wired first, then `options` are shallow-merged on top:
 *
 * - `config` — `Partial<Config>`; the global config table below. Shallow merge, so a
 *   nested object (`app`, `web`, `signing`) is REPLACED whole, never deep-merged.
 * - `pluginConfigs` — per-plugin overrides keyed by plugin name; the second table below.
 * - `plugins` — extra consumer `PluginInstance[]` appended to the defaults; default `[]`.
 * - `onReady` / `onError` / `onStart` / `onStop` — optional lifecycle callbacks.
 *
 * Global config (`config`) — every default lives in `src/config.ts`:
 *
 * | Field | Type | Default |
 * |---|---|---|
 * | `app` | `{ name; identifier; version?; icon?; category?; buildNumber?; orientation?; backgroundColor?; adaptiveIconInset?; keepScreenOn?; launch?; localizations? }` | `{ name: "", identifier: "" }` — both validated non-empty at composition; `buildNumber` is also the Android `versionCode` (a whole number from 1 to 2100000000, checked at generate, android only); `orientation` (`"portrait" \| "landscape" \| "any"`) is a build-time mobile lock, `backgroundColor` a hex window colour, `adaptiveIconInset` the Android adaptive icon inset (percent per side, `0 < n ≤ 30`), `keepScreenOn` turns the iOS idle timer off, `launch` is the still the Android shell holds until the page calls `window.__mokuLaunch?.ready()`, `localizations` is the BCP 47 tags the app declares to the phone, development language first (unset declares nothing and a kept tree loses what an earlier build declared) |
 * | `web` | `{ build; devCommand; devUrl; dist; cwd? }` | `"bun run build"`, `"bun run dev"`, `"http://localhost:5173"`, `"dist"` |
 * | `system` | `ReadonlyArray<{ name: string }>` | `[]` — the composed `@moku-labs/system` plugins |
 * | `capabilities` | `Partial<CapabilityConfigMap>` | `{}` — keys: `store`, `notification`, `clipboard-manager`, `tray`, `deep-link`, `back`, `haptics`, `opener`, `shell`, `purchases` |
 * | `targets` | `readonly Target[]` | `hostTargets(process.platform)` — one desktop target, mobile is opt-in |
 * | `projectDir` | `string` | `".moku/tauri"` — generated Tauri project (gitignored build output) |
 * | `outDir` | `string` | `"dist-native"` — installer delivery root |
 * | `signing` | `SigningConfig` | `{}` — identifiers and env-var NAMES only, never secrets; the generated iOS minimum falls back to `"15.0"` |
 * | `ios` | `{ infoPlist?; privacyManifest? }` | unset — `infoPlist` merges into `Info.plist` (`app.orientation` wins a shared key); `privacyManifest` is the absolute path of the bundle's `PrivacyInfo.xcprivacy`, and unset removes one an earlier build left |
 *
 * Every generated `Cargo.toml` carries a size `[profile.release]`, and a store build sets
 * `build.removeUnusedCommands` in `tauri.conf.json`. Each iOS patch pass keeps the deployment
 * target and the privacy manifest in both `project.yml` and `project.pbxproj`, because a kept
 * tree never runs xcodegen again.
 *
 * Per-plugin config (`pluginConfigs`) — each plugin's own defaults, all seams `undefined`
 * so the real implementation runs unless a test injects one:
 *
 * | Plugin | Field | Default | What it is |
 * |---|---|---|---|
 * | `tauri` | `spawnImpl` | `undefined` | injectable spawn; real = detached process-group spawn |
 * | `tauri` | `nodePath` | `undefined` | explicit `node` path; real = PATH walk (never `process.execPath`, which is bun here) |
 * | `tauri` | `arch` | `undefined` | host arch the iOS simulator slice is derived from; real = `process.arch` (`x64` → `x86_64`, else `<arch>-sim`) |
 * | `tauri` | `readiness` | `{ intervalMs: 250, timeoutMs: 60_000 }` | `dev()`'s devUrl poll cadence (no stdout ready marker exists — tauri#4740) |
 * | `doctor` | `probeImpl` | `undefined` | injectable probe runner; real = `which`/`--version` subprocesses |
 * | `doctor` | `probeTimeoutMs` | `10_000` | per-check budget; a check that outruns it yields a `warn` |
 * | `cli` | `renderImpl` | `undefined` | injectable render sink; real = branded console (MC1) |
 * | `cli` | `confirmImpl` | `undefined` | injectable confirm; real = styled branded confirm (gates a full `clean()`) |
 * | `env` (core) | `providers` | `[workerSafeProcessEnv()]` | seeded in `src/config.ts`; untyped on `createApp`, so pass a pre-built options object — and overriding REPLACES the list, so re-add it |
 * @example
 * ```ts
 * import { createApp } from "@moku-labs/native";
 * import { systemPlugins } from "./system";
 *
 * export const native = createApp({
 *   config: {
 *     app: { name: "MyApp", identifier: "com.example.myapp", icon: "assets/icon.png" },
 *     system: systemPlugins,
 *     targets: ["macos", "ios"],
 *     signing: { apple: { teamId: "ABCDE12345", exportMethod: "app-store-connect" } }
 *   }
 * });
 *
 * await native.cli.build({ target: "macos" });
 * ```
 */
import { coreConfig, createCore } from "./config";
import { buildPlugin, cliPlugin, doctorPlugin, projectPlugin, tauriPlugin } from "./plugins";

const framework = createCore(coreConfig, {
  // Dependency order: project/tauri → build/doctor → cli. Every plugin's own defaults
  // live in its `src/plugins/<name>/index.ts`, so this call carries no pluginConfigs.
  plugins: [projectPlugin, tauriPlugin, buildPlugin, doctorPlugin, cliPlugin]
});

// ─── Framework API ───────────────────────────────────────────
/**
 * Creates a native consumer app (Layer 3) from this framework.
 *
 * Wires the five framework plugins plus `log`/`env`, validates app identity at
 * composition time, and returns the frozen, fully-typed app. See the file JSDoc above
 * for the full options/defaults tables.
 *
 * @param options - Optional `{ config?, pluginConfigs?, plugins?, onReady?, onError?, onStart?,
 *   onStop? }`: a `Partial<Config>` shallow-merged over the defaults, per-plugin overrides
 *   keyed by plugin name, extra consumer plugins appended to the defaults, and lifecycle
 *   callbacks.
 * @returns The frozen, fully-typed app: `start`/`stop` plus one API per plugin
 *   (`app.cli`, `app.build`, `app.doctor`, `app.project`, `app.tauri`).
 * @example
 * ```ts
 * export const native = createApp({ config: { app: { name: "MyApp", identifier: "com.example.myapp" } } });
 * ```
 */
export const createApp = framework.createApp;

/**
 * Creates a consumer-authored plugin bound to this framework's chain.
 *
 * @param name - Unique plugin id; becomes the plugin's key on the app.
 * @param spec - Plugin spec (config, state, api, hooks, lifecycle); every type infers from it.
 * @returns A typed plugin instance for the `createCore` or `createApp` plugins array.
 * @example
 * ```ts
 * const myPlugin = createPlugin("my", { api: () => ({}) });
 * ```
 */
export const createPlugin = framework.createPlugin;

// ─── Plugins + Plugin Types ──────────────────────────────────
export { buildPlugin, cliPlugin, doctorPlugin, projectPlugin, tauriPlugin } from "./plugins";
export type { Build, Cli, Doctor, Project, Tauri } from "./plugins";

// ─── Helpers + Constants ─────────────────────────────────────
export { hostTargets, PHASE_ORDER, TARGETS } from "./config";
// The one runtime value a plugin namespace cannot carry: the plugin type namespaces are
// type-only (`export type * as Tauri`), so the error class is re-exported by name.
export { TauriError } from "./plugins";

// ─── Types ───────────────────────────────────────────────────
export type {
  AppleExportMethod,
  AppleSigning,
  BuildFlavor,
  BuildProfile,
  CapabilityConfigMap,
  Config,
  Events,
  LaunchConfig,
  MobileTarget,
  NativeCompleteEvent,
  NativePhase,
  NativePhaseEvent,
  Orientation,
  PlistValue,
  SigningConfig,
  Target,
  TauriRunner
} from "./config";
