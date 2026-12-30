/**
 * @file project plugin generator — main.rs/lib.rs with mobile entry point, plugin init
 * lines, the iOS setup hook (the safe area, and the idle timer with `app.keepScreenOn`) and
 * the phone asset reader that serves the web build from the app's own files.
 */
import { IOS_ASSETS_DIRECTORY, WEB_DIRECTORY } from "../layout";
import { crateIdent, sanitizePackageName } from "./cargo";
import type { Artifact, GeneratorInput } from "./types";

/**
 * `Manager` brings `get_webview_window` into scope. Only the iOS arm of the setup hook
 * calls it, so the import is iOS-only too: anywhere else it would be an unused import.
 */
const IOS_MANAGER_IMPORT = ['#[cfg(target_os = "ios")]', "use tauri::Manager;"];

/**
 * The safe-area setup hook up to the end of the iOS closure, as verified on the iOS 26.3
 * simulator. UIKit shrinks a WKWebView page by the safe area while its scroll view stays on
 * `.automatic`; `.never` gives the page the whole screen, and CSS `env(safe-area-inset-*)`
 * still reports the notch. iOS 26 also draws a scroll edge effect under the status bar, which
 * Reduce Transparency turns into an opaque band in the page colour (seen on an iPhone 13 mini
 * and on the iOS 27 simulator), so the hook hides the four edge effects. The `cfg` makes it a
 * no-op off iOS, so `lib.rs` does not differ per target. The window is tauri's default `main`
 * label: the generated `app.windows` entry carries none.
 */
const SAFE_AREA_SETUP = [
  "    .setup(|_app| {",
  "      // wry leaves WKWebView's scroll view on .automatic, which shrinks the page by the",
  "      // safe area (tauri-apps/tauri#8166). .never gives the page the full screen.",
  '      #[cfg(target_os = "ios")]',
  '      if let Some(window) = _app.get_webview_window("main") {',
  "        window.with_webview(|webview| unsafe {",
  "          use objc2::{msg_send, runtime::AnyObject, sel};",
  "          let wk = &*(webview.inner() as *mut AnyObject);",
  "          let scroll: *mut AnyObject = msg_send![wk, scrollView];",
  "          // iOS 26 draws a scroll edge effect under the status bar and the home indicator. With",
  "          // Reduce Transparency it is an opaque band in the page colour over the game, so it is",
  "          // hidden: the page never scrolls. Older iOS has no such selector and is left alone.",
  "          for name in [sel!(topEdgeEffect), sel!(leftEdgeEffect), sel!(bottomEdgeEffect), sel!(rightEdgeEffect)] {",
  "            let has: bool = msg_send![&*scroll, respondsToSelector: name];",
  "            if has {",
  "              let effect: *mut AnyObject = msg_send![&*scroll, performSelector: name];",
  "              let _: () = msg_send![&*effect, setHidden: true];",
  "            }",
  "          }",
  "          // UIScrollViewContentInsetAdjustmentNever = 2",
  "          let _: () = msg_send![&*scroll, setContentInsetAdjustmentBehavior: 2isize];"
];

/**
 * The `app.keepScreenOn` calls, the tail of the iOS closure: `with_webview` runs on the main
 * thread, the one UIKit wants them on, and the page cannot do this for itself on iOS.
 */
const IDLE_TIMER_CALLS = [
  "          // iOS refuses navigator.wakeLock until the first tap, so the app does it at launch.",
  "          let application: *mut AnyObject = msg_send![objc2::class!(UIApplication), sharedApplication];",
  "          let _: () = msg_send![&*application, setIdleTimerDisabled: true];"
];

/**
 * The phone asset reader. `generate_context!` embeds the web build in the native library. Apple
 * refuses an executable over 500 MB (error 90122), Google Play a base module over 500 MB, and an
 * Android `.aab` holds one library per ABI. Its `assets` argument replaces that embedding, so on
 * a phone the pages come from files the before-build command of `tauri.conf.json` stages
 * (`stagePhoneWebBuild`):
 *
 * - iOS: `<App>.app/assets/web`, plain files beside the executable.
 * - Android: `web/` in the app's assets. Android merges an install-time asset pack into them, so
 *   an `.aab` (pack) and an `.apk` (assets of the app itself) read the same way. The native
 *   manager works only while the Java one lives, so its reference is never released.
 *
 * Tauri still answers the same page URLs: a file this reader does not have goes through Tauri's
 * own fallbacks to `index.html`. Only plain names are read, so a request cannot climb out of the
 * folder. `iter` and `csp_hashes` are empty: the generated project lists no assets and sets no CSP.
 */
const PHONE_WEB_FILES = [
  "/// Serves the web build from the app's own files, not from inside the native library.",
  '#[cfg(target_os = "ios")]',
  "struct WebFiles(std::path::PathBuf);",
  "",
  '#[cfg(target_os = "ios")]',
  "impl WebFiles {",
  "  fn open() -> Self {",
  '    let executable = std::env::current_exe().expect("the app has no executable path");',
  `    Self(executable.with_file_name("${IOS_ASSETS_DIRECTORY}").join("${WEB_DIRECTORY}"))`,
  "  }",
  "",
  "  fn read(&self, name: &std::path::Path) -> Option<Vec<u8>> {",
  "    std::fs::read(self.0.join(name)).ok()",
  "  }",
  "}",
  "",
  "/// Serves the web build from the app's assets, which an install-time asset pack is part of.",
  '#[cfg(target_os = "android")]',
  "struct WebFiles(ndk::asset::AssetManager);",
  "",
  '#[cfg(target_os = "android")]',
  "impl WebFiles {",
  "  fn open() -> Self {",
  "    let android = ndk_context::android_context();",
  '    let vm = unsafe { jni::JavaVM::from_raw(android.vm().cast()) }.expect("no Java VM");',
  '    let mut env = vm.attach_current_thread().expect("the Java VM refused this thread");',
  "    let context = unsafe { jni::objects::JObject::from_raw(android.context().cast()) };",
  "    let manager = env",
  '      .call_method(&context, "getAssets", "()Landroid/content/res/AssetManager;", &[])',
  "      .and_then(|value| value.l())",
  "      .and_then(|manager| env.new_global_ref(manager))",
  '      .expect("the app has no asset manager");',
  "    // The native manager lives as long as the Java one, so the reference is never released.",
  "    let manager = std::mem::ManuallyDrop::new(manager);",
  "    let native = unsafe {",
  "      ndk_sys::AAssetManager_fromJava(env.get_raw().cast(), manager.as_raw().cast())",
  "    };",
  '    let native = std::ptr::NonNull::new(native).expect("the app has no native asset manager");',
  "    Self(unsafe { ndk::asset::AssetManager::from_ptr(native) })",
  "  }",
  "",
  "  fn read(&self, name: &std::path::Path) -> Option<Vec<u8>> {",
  `    let path = std::ffi::CString::new(format!("${WEB_DIRECTORY}/{}", name.to_str()?)).ok()?;`,
  "    let mut asset = self.0.open(&path)?;",
  "    let mut bytes = Vec::with_capacity(asset.length());",
  "    std::io::Read::read_to_end(&mut asset, &mut bytes).ok()?;",
  "    Some(bytes)",
  "  }",
  "}",
  "",
  "#[cfg(mobile)]",
  "impl<R: tauri::Runtime> tauri::Assets<R> for WebFiles {",
  "  fn get(&self, key: &tauri::utils::assets::AssetKey) -> Option<std::borrow::Cow<'_, [u8]>> {",
  "    let name = std::path::Path::new(key.as_ref().trim_start_matches('/'));",
  "    let plain = name.components().all(|part| matches!(part, std::path::Component::Normal(_)));",
  "    if !plain {",
  "      return None;",
  "    }",
  "    self.read(name).map(std::borrow::Cow::Owned)",
  "  }",
  "",
  "  fn iter(&self) -> Box<tauri::utils::assets::AssetsIter<'_>> {",
  "    Box::new(std::iter::empty())",
  "  }",
  "",
  "  fn csp_hashes(",
  "    &self,",
  "    _html_path: &tauri::utils::assets::AssetKey,",
  "  ) -> Box<dyn Iterator<Item = tauri::utils::assets::CspHash<'_>> + '_> {",
  "    Box::new(std::iter::empty())",
  "  }",
  "}"
];

/** The app context: a phone reads the web build from the app's files, a desktop embeds it. */
const CONTEXT = [
  "  #[cfg(mobile)]",
  "  let context = tauri::generate_context!(assets = WebFiles::open());",
  "  #[cfg(not(mobile))]",
  "  let context = tauri::generate_context!();"
];

/** Closes the iOS closure and the setup hook. */
const SETUP_END = ["        })?;", "      }", "      Ok(())", "    })"];

/**
 * Generates `src-tauri/src/lib.rs` and `src-tauri/src/main.rs`. `lib.rs` carries the
 * `#[cfg_attr(mobile, tauri::mobile_entry_point)]`-annotated `run()` with one
 * `.plugin(...)` init line per resolved capability that has a real Rust init (rows
 * without one, e.g. tray's cargo-feature row, contribute no line), then the iOS
 * safe-area `.setup` hook, which turns the idle timer off too with `app.keepScreenOn`. On a
 * phone the web build is read from the app's own files instead of being embedded in the library;
 * `main.rs` is a thin entry point that calls into the lib crate.
 *
 * @param input - Frozen global config + capabilities resolved for the target.
 * @returns Artifacts for `src-tauri/src/lib.rs` and `src-tauri/src/main.rs`.
 * @example
 * ```ts
 * generateRust({ global, target: "android", capabilities: [], profile: "store" }).map(file => file.path);
 * // ["src-tauri/src/lib.rs", "src-tauri/src/main.rs"]
 * ```
 */
export function generateRust(input: GeneratorInput): Artifact[] {
  const packageIdent = crateIdent(sanitizePackageName(input.global.app.name));
  const pluginLines = input.capabilities
    .filter(capability => Boolean(capability.rustInit))
    .map(capability => `    .plugin(${capability.rustInit})`)
    .toSorted();

  const library = [
    ...IOS_MANAGER_IMPORT,
    "",
    ...PHONE_WEB_FILES,
    "",
    "#[cfg_attr(mobile, tauri::mobile_entry_point)]",
    "pub fn run() {",
    ...CONTEXT,
    "  tauri::Builder::default()",
    ...pluginLines,
    ...SAFE_AREA_SETUP,
    ...(input.global.app.keepScreenOn ? IDLE_TIMER_CALLS : []),
    ...SETUP_END,
    "    .run(context)",
    '    .expect("error while running tauri application");',
    "}",
    ""
  ].join("\n");

  const main = [
    '#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]',
    "",
    "fn main() {",
    `  ${packageIdent}_lib::run();`,
    "}",
    ""
  ].join("\n");

  return [
    { path: "src-tauri/src/lib.rs", content: library },
    { path: "src-tauri/src/main.rs", content: main }
  ];
}
