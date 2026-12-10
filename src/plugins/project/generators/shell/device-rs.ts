/**
 * @file project plugin generator — the Rust text of the shell crate's device read: the pure
 * helpers, one `read_device` per platform, the script `init()` hands to the webview, and the
 * `cargo test` module of the helpers. A leaf: it imports nothing from its siblings, so
 * `rust.ts` splices it into `src/lib.rs` and `page-script.ts` names its placeholder.
 */

/**
 * The one token of `src/page.js` that Rust replaces with the device JSON object at `init()`:
 * a marker comment followed by `null`, which is also valid JavaScript on its own. Left alone
 * (a read that did not happen) it stays `null`, and the page then shows an all-null device.
 * `page.js` carries it exactly once, and `lib.rs` names the same text, so the replacement can
 * never miss.
 */
export const SHELL_DEVICE_PLACEHOLDER = "/*@moku-device@*/null";

/**
 * The device read, as Rust: the pure helpers (each with a case in {@link TESTS_RS}), one
 * `read_device` per platform, and the script `init()` hands to the webview. No `unwrap`,
 * `expect` or panic anywhere: a read that fails is `None`, and the page shows `null`. It
 * expects `PAGE_SCRIPT` to be in scope in `lib.rs`.
 */
export const DEVICE_RS = `/// The marker page.js carries once; Rust puts the device JSON in its place at init().
const DEVICE_PLACEHOLDER: &str = "${SHELL_DEVICE_PLACEHOLDER}";

/// The device as read at start. A field is None when its read failed or came back empty.
struct Device {
  model: Option<String>,
  manufacturer: Option<String>,
  sdk: Option<u32>,
  ram_gb: Option<u64>,
}

/// A read string, trimmed; an empty one is no value.
#[allow(dead_code)]
fn clean(raw: &str) -> Option<String> {
  let trimmed = raw.trim();
  if trimmed.is_empty() {
    None
  } else {
    Some(trimmed.to_string())
  }
}

/// An SDK level: a trimmed decimal integer above zero.
#[allow(dead_code)]
fn parse_sdk(raw: &str) -> Option<u32> {
  let trimmed = raw.trim();
  if !trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
    return None;
  }
  trimmed.parse::<u32>().ok().filter(|level| *level > 0)
}

/// Installed RAM in GB, rounded UP (a 6 GB phone reads 5.3 GiB of MemTotal); None for 0 or no read.
fn ram_gb(bytes: Option<u64>) -> Option<u64> {
  bytes.filter(|bytes| *bytes > 0).map(|bytes| bytes.div_ceil(1 << 30))
}

/// pages * page size in bytes. Both are widened to u64 first (on 32-bit Android a c_long is an
/// i32 and the product of a 6 GB phone does not fit), and a value of 0 or less, or an overflow, is None.
#[allow(dead_code)]
fn phys_bytes(pages: i64, page: i64) -> Option<u64> {
  if pages <= 0 || page <= 0 {
    return None;
  }
  (pages as u64).checked_mul(page as u64)
}

/// One Android system property (a buffer of PROP_VALUE_MAX bytes); a length of 0 or less is None.
#[cfg(target_os = "android")]
fn property(name: &std::ffi::CStr) -> Option<String> {
  let mut value = [0 as libc::c_char; 92];
  // SAFETY: name is NUL-terminated and the buffer is PROP_VALUE_MAX bytes, the most the call writes.
  let length = unsafe { libc::__system_property_get(name.as_ptr(), value.as_mut_ptr()) };
  if length <= 0 {
    return None;
  }
  // SAFETY: the call wrote a NUL-terminated string into the buffer.
  let text = unsafe { std::ffi::CStr::from_ptr(value.as_ptr()) }.to_string_lossy();
  clean(&text)
}

/// The Android device: system properties and the physical memory.
#[cfg(target_os = "android")]
fn read_device() -> Device {
  // SAFETY: sysconf reads no memory of ours; the results are widened before they are multiplied.
  let pages = unsafe { libc::sysconf(libc::_SC_PHYS_PAGES) as i64 };
  let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) as i64 };
  Device {
    model: property(c"ro.product.model"),
    manufacturer: property(c"ro.product.manufacturer"),
    sdk: property(c"ro.build.version.sdk").and_then(|raw| parse_sdk(&raw)),
    ram_gb: ram_gb(phys_bytes(pages, page)),
  }
}

/// The iOS device: the machine name from uname (a Simulator reports its Mac's) and hw.memsize.
#[cfg(target_os = "ios")]
fn read_device() -> Device {
  // SAFETY: uname fills a zeroed utsname, whose machine field it NUL-terminates.
  let mut name: libc::utsname = unsafe { std::mem::zeroed() };
  let named = unsafe { libc::uname(&mut name) };
  let model = if named == 0 {
    let text = unsafe { std::ffi::CStr::from_ptr(name.machine.as_ptr()) }.to_string_lossy();
    clean(&text)
  } else {
    None
  };
  let mut memory: u64 = 0;
  let mut size = std::mem::size_of::<u64>();
  // SAFETY: memory is the 8 bytes size announces; the name is NUL-terminated.
  let status = unsafe {
    libc::sysctlbyname(
      c"hw.memsize".as_ptr(),
      (&mut memory as *mut u64).cast(),
      &mut size,
      std::ptr::null_mut(),
      0,
    )
  };
  let bytes = if status == 0 && size == std::mem::size_of::<u64>() { Some(memory) } else { None };
  Device {
    model,
    manufacturer: Some("Apple".to_string()),
    sdk: None,
    ram_gb: ram_gb(bytes),
  }
}

/// Any other host (never composed there, but the crate must compile): nothing is readable.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
fn read_device() -> Device {
  Device { model: None, manufacturer: None, sdk: None, ram_gb: ram_gb(None) }
}

/// page.js with the device JSON where the placeholder stands. One allocation, at start.
fn page_script(device: &Device) -> String {
  let json = serde_json::json!({
    "model": device.model,
    "manufacturer": device.manufacturer,
    "sdk": device.sdk,
    "ramGb": device.ram_gb,
  });
  let text = serde_json::to_string(&json).unwrap_or_else(|_| DEVICE_PLACEHOLDER.to_string());
  PAGE_SCRIPT.replacen(DEVICE_PLACEHOLDER, &text, 1)
}
`;

/** The Rust unit tests of the helpers: the rules the device read stands on. Run with `cargo test` on the host. */
export const TESTS_RS = String.raw`#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn clean_trims_and_drops_empty() {
    assert_eq!(clean("  SM-A266B\n"), Some("SM-A266B".to_string()));
    assert_eq!(clean(""), None);
    assert_eq!(clean("  "), None);
    assert_eq!(clean(&String::from_utf8_lossy(b"Pixel \xff")), Some("Pixel \u{fffd}".to_string()));
  }

  #[test]
  fn parse_sdk_takes_a_positive_decimal() {
    assert_eq!(parse_sdk("36"), Some(36));
    assert_eq!(parse_sdk(" 35\n"), Some(35));
    assert_eq!(parse_sdk("0"), None);
    assert_eq!(parse_sdk("-1"), None);
    assert_eq!(parse_sdk("+36"), None);
    assert_eq!(parse_sdk("x"), None);
    assert_eq!(parse_sdk(""), None);
  }

  #[test]
  fn ram_gb_rounds_up() {
    assert_eq!(ram_gb(Some(5_691_174_912)), Some(6));
    assert_eq!(ram_gb(Some(6 << 30)), Some(6));
    assert_eq!(ram_gb(Some((6 << 30) + 1)), Some(7));
    assert_eq!(ram_gb(Some(1)), Some(1));
    assert_eq!(ram_gb(Some(0)), None);
    assert_eq!(ram_gb(None), None);
  }

  #[test]
  fn phys_bytes_multiplies_without_overflow() {
    assert_eq!(phys_bytes(1_389_447, 4096), Some(5_691_174_912));
    assert_eq!(phys_bytes(1_500_000, 4096), Some(6_144_000_000));
    assert_eq!(phys_bytes(-1, 4096), None);
    assert_eq!(phys_bytes(0, 4096), None);
    assert_eq!(phys_bytes(1_389_447, 0), None);
    assert_eq!(phys_bytes(i64::MAX, 4096), None);
  }

  #[test]
  fn page_script_carries_the_device_in_place_of_the_placeholder() {
    assert_eq!(PAGE_SCRIPT.matches(DEVICE_PLACEHOLDER).count(), 1);
    let device = Device {
      model: Some("SM-A266B".to_string()),
      manufacturer: Some("samsung".to_string()),
      sdk: Some(36),
      ram_gb: Some(6),
    };
    let script = page_script(&device);
    assert!(!script.contains(DEVICE_PLACEHOLDER));
    assert!(script.contains(r#""ramGb":6"#));
    assert!(script.contains(r#""model":"SM-A266B""#));
  }

  #[test]
  fn an_unreadable_device_is_all_null() {
    let device = Device { model: None, manufacturer: None, sdk: None, ram_gb: None };
    assert!(page_script(&device).contains(r#""ramGb":null"#));
  }
}
`;
