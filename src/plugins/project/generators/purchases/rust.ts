/**
 * @file project plugin generator — the purchases crate's Rust side: `Cargo.toml`,
 * `build.rs`, `src/lib.rs` and `permissions/default.toml`.
 */
import { TAURI_VERSION_REQ } from "../cargo";
import { SHELL_GENERATED_NOTICE } from "../shell/rust";
import type { Artifact } from "../types";

/**
 * The four purchases commands, as the page invokes them (`plugin:moku-purchases|<command>`).
 * One list feeds `build.rs` (which generates `allow-<command>`), `permissions/default.toml`
 * (which grants them) and the handler in `lib.rs`, so a command can never be declared but
 * denied, or granted but missing. Each forwards to the Kotlin or Swift method of the same name.
 */
export const PURCHASES_COMMANDS = ["products", "buy", "records", "finish"] as const;

/** The Kotlin package of the plugin class — also the Android module's namespace. */
export const PURCHASES_ANDROID_PACKAGE = "app.moku.purchases";

/** The plugin class: the Kotlin one Rust registers by name, and its Swift twin. */
export const PURCHASES_PLUGIN_CLASS = "MokuPurchasesPlugin";

/** The C function that makes the Swift plugin: Rust links it by this name, Swift exports it. */
export const PURCHASES_IOS_INIT = "init_plugin_moku_purchases";

/** The crate's package name — `links` must carry it too, or the Tauri CLI never finds the Android library; the Swift package and its library carry it as well. */
export const CRATE_NAME = "tauri-plugin-moku-purchases";

/** One command's Rust parameters (`name: Type`) and the JSON payload the native plugin receives. */
type CommandShape = { readonly parameters: string; readonly payload: string };

/**
 * The typed arguments of each command and what `forward` sends. Tauri maps the page's
 * `transactionId` to the Rust `transaction_id`; the payload hands it over under
 * `"transactionId"`, the name of the Kotlin `@InvokeArg` and the Swift `Decodable` field.
 */
const COMMAND_SHAPES: Readonly<Record<(typeof PURCHASES_COMMANDS)[number], CommandShape>> = {
  products: { parameters: ", ids: Vec<String>", payload: '"ids": ids' },
  buy: { parameters: ", store: String, kind: String", payload: '"store": store, "kind": kind' },
  records: { parameters: "", payload: "" },
  finish: {
    parameters: ", transaction_id: String, kind: String",
    payload: '"transactionId": transaction_id, "kind": kind'
  }
};

/**
 * Renders the `#[tauri::command]` that forwards one command, with its arguments, to the
 * native plugin.
 *
 * @param command - One of {@link PURCHASES_COMMANDS}.
 * @returns The Rust source of the command function.
 * @example
 * ```ts
 * rustCommand("records"); // '#[tauri::command]\nasync fn records<R: Runtime>(app: AppHandle<R>) -> …'
 * ```
 */
function rustCommand(command: (typeof PURCHASES_COMMANDS)[number]): string {
  const { parameters, payload } = COMMAND_SHAPES[command];
  return [
    "#[tauri::command]",
    `async fn ${command}<R: Runtime>(app: AppHandle<R>${parameters}) -> Result<Value, String> {`,
    `  forward(&app, "${command}", serde_json::json!({ ${payload} })).await`,
    "}"
  ].join("\n");
}

/** The commands, each double-quoted, joined with `", "`. */
const QUOTED_COMMANDS = PURCHASES_COMMANDS.map(command => `"${command}"`).join(", ");

/** The `allow-<command>` permission of each command, each double-quoted, joined with `", "`. */
const QUOTED_PERMISSIONS = PURCHASES_COMMANDS.map(command => `"allow-${command}"`).join(", ");

/** `Cargo.toml`: the shell's, under this crate's name. */
const CARGO_TOML = [
  `# ${SHELL_GENERATED_NOTICE}`,
  "[package]",
  `name = "${CRATE_NAME}"`,
  'version = "1.0.0"',
  'edition = "2021"',
  `links = "${CRATE_NAME}"`,
  "publish = false",
  "",
  "[dependencies]",
  `tauri = { version = "${TAURI_VERSION_REQ}" }`,
  'serde = "1"',
  'serde_json = "1"',
  "",
  "[build-dependencies]",
  'tauri-plugin = { version = "2", features = ["build"] }',
  ""
].join("\n");

/** `build.rs`: generates `allow-<command>` per command and wires the Android module and the Swift package. */
const BUILD_RS = [
  `// ${SHELL_GENERATED_NOTICE}`,
  `const COMMANDS: &[&str] = &[${QUOTED_COMMANDS}];`,
  "",
  "fn main() {",
  '  tauri_plugin::Builder::new(COMMANDS).android_path("android").ios_path("ios").build();',
  "}",
  ""
].join("\n");

/** `permissions/default.toml`: the `moku-purchases:default` set the app's capability grants. */
const DEFAULT_TOML = [
  `# ${SHELL_GENERATED_NOTICE}`,
  "[default]",
  'description = "Every command of the moku purchases: products, buy, records and finish."',
  `permissions = [${QUOTED_PERMISSIONS}]`,
  ""
].join("\n");

/** `src/lib.rs`: the plugin — Kotlin or Swift registration and four forwarding commands, no page script. */
const LIB_RS = [
  `// ${SHELL_GENERATED_NOTICE}`,
  "use serde_json::Value;",
  "use tauri::{",
  "  plugin::{Builder, TauriPlugin},",
  "  AppHandle, Runtime,",
  "};",
  "",
  "#[cfg(mobile)]",
  "use tauri::{plugin::PluginHandle, Manager};",
  "",
  '#[cfg(target_os = "ios")]',
  `tauri::ios_plugin_binding!(${PURCHASES_IOS_INIT});`,
  "",
  "/// The Kotlin or Swift side of the purchases, registered at setup.",
  "#[cfg(mobile)]",
  "struct MokuPurchases<R: Runtime>(PluginHandle<R>);",
  "",
  "/// Forwards one command and its arguments to the native plugin. The async variant of",
  "/// run_mobile_plugin: a buy waits on the store sheet for as long as the player takes, and",
  "/// must not hold an async runtime thread meanwhile.",
  "#[cfg(mobile)]",
  "async fn forward<R: Runtime>(app: &AppHandle<R>, command: &str, args: Value) -> Result<Value, String> {",
  "  app",
  "    .state::<MokuPurchases<R>>()",
  "    .0",
  "    .run_mobile_plugin_async(command, args)",
  "    .await",
  "    .map_err(|error| error.to_string())",
  "}",
  "",
  "/// On desktop there is no store to answer.",
  "#[cfg(desktop)]",
  "async fn forward<R: Runtime>(_app: &AppHandle<R>, _command: &str, _args: Value) -> Result<Value, String> {",
  '  Err("purchases: only on Android and iOS".to_string())',
  "}",
  "",
  ...PURCHASES_COMMANDS.flatMap(command => [rustCommand(command), ""]),
  "/// The moku purchases: the Play Billing or StoreKit plugin and its commands. The page side,",
  "/// `__MOKU_NATIVE__.purchases`, is the moku shell's page script.",
  "pub fn init<R: Runtime>() -> TauriPlugin<R> {",
  '  Builder::new("moku-purchases")',
  `    .invoke_handler(tauri::generate_handler![${PURCHASES_COMMANDS.join(", ")}])`,
  "    .setup(|_app, _api| {",
  '      #[cfg(target_os = "android")]',
  "      {",
  `        let handle = _api.register_android_plugin("${PURCHASES_ANDROID_PACKAGE}", "${PURCHASES_PLUGIN_CLASS}")?;`,
  "        _app.manage(MokuPurchases(handle));",
  "      }",
  '      #[cfg(target_os = "ios")]',
  "      {",
  `        let handle = _api.register_ios_plugin(${PURCHASES_IOS_INIT})?;`,
  "        _app.manage(MokuPurchases(handle));",
  "      }",
  "      Ok(())",
  "    })",
  "    .build()",
  "}",
  ""
].join("\n");

/**
 * Generates the purchases crate's Rust and permission files, paths relative to the crate
 * root. They carry no app input.
 *
 * @returns Artifacts for `Cargo.toml`, `build.rs`, `src/lib.rs` and `permissions/default.toml`.
 * @example
 * ```ts
 * purchasesRustArtifacts().map(artifact => artifact.path);
 * // ["Cargo.toml", "build.rs", "src/lib.rs", "permissions/default.toml"]
 * ```
 */
export function purchasesRustArtifacts(): Artifact[] {
  return [
    { path: "Cargo.toml", content: CARGO_TOML },
    { path: "build.rs", content: BUILD_RS },
    { path: "src/lib.rs", content: LIB_RS },
    { path: "permissions/default.toml", content: DEFAULT_TOML }
  ];
}
