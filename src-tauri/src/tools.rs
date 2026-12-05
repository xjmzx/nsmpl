//! Resolving the external tools this suite shells out to — ffmpeg, ffprobe
//! and aubio — to an absolute path before spawning them.
//!
//! VENDORED: byte-identical in nplay, nsmpl and ntree. Change it in one and
//! copy it to the others; `diff` the three before finishing.
//!
//! Why this exists. `Command::new("ffmpeg")` searches the *process* PATH, and
//! a macOS .app launched from Finder, Spotlight or the Dock does not inherit a
//! login shell's PATH. It inherits launchd's, which on a stock system is
//! `/usr/bin:/bin:/usr/sbin:/sbin` — Homebrew's `/opt/homebrew/bin` is not on
//! it. So `brew install ffmpeg` puts the binary somewhere the app cannot see,
//! and the app then reports "ffmpeg not found on PATH": true, and useless. The
//! user did install it.
//!
//! The reason this stayed hidden is that every way a developer runs the app
//! DOES work. `cargo run`, `npm run tauri dev` and launching the binary from a
//! terminal all inherit the shell's PATH. The fault appears only once the app
//! is in /Applications and launched the way a user launches it.
//!
//! Linux is unaffected in practice — ffmpeg installs to /usr/bin, which is on
//! every PATH including a .desktop launch's. These apps were developed on
//! Linux, which is why nobody hit this.
//!
//! Windows is left to PATH alone: there is no equivalent well-known location
//! to guess at, and installers there do put their tools on PATH.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

/// Directories searched *after* PATH, for the case above. Order matters:
/// Homebrew's arm64 prefix first, then its Intel/x86 prefix, then MacPorts.
#[cfg(target_os = "macos")]
const EXTRA_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"];

/// Kept deliberately short. These are already on any sane PATH; they are here
/// only so a stripped environment (a .desktop entry with a scrubbed PATH, a
/// container) still resolves rather than failing with a confusing message.
#[cfg(target_os = "linux")]
const EXTRA_DIRS: &[&str] = &["/usr/local/bin", "/usr/bin", "/bin", "/snap/bin"];

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
const EXTRA_DIRS: &[&str] = &[];

/// Only *successful* resolutions are cached. A negative result is not, on
/// purpose: someone who hits the "not found" message will go and install the
/// tool, and caching the miss would keep the app lying to them until they
/// restarted it. A miss costs a handful of `stat` calls.
fn cache() -> &'static Mutex<HashMap<String, PathBuf>> {
    static CACHE: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// An env var to force one tool's location, e.g. `NDISC_TOOL_FFMPEG=/path/ffmpeg`.
/// The escape hatch for a machine where the tool lives somewhere unguessable,
/// and the way to test a specific build. Checked before anything else.
fn env_override(name: &str) -> Option<PathBuf> {
    let var = format!("NDISC_TOOL_{}", name.to_uppercase());
    let raw = std::env::var_os(var)?;
    let p = PathBuf::from(raw);
    is_executable(&p).then_some(p)
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p)
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(p: &Path) -> bool {
    p.is_file()
}

/// `name` is bare ("ffmpeg"); the platform's executable suffix is appended, so
/// this resolves ffmpeg.exe on Windows without every call site knowing.
fn candidate(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
}

/// Absolute path to `name`, or None. PATH first so a user's own build or a
/// version manager still wins over whatever is in /opt/homebrew.
pub fn resolve(name: &str) -> Option<PathBuf> {
    if let Some(hit) = cache().lock().ok().and_then(|c| c.get(name).cloned()) {
        return Some(hit);
    }
    let found = env_override(name)
        .or_else(|| {
            std::env::var_os("PATH").and_then(|path| {
                std::env::split_paths(&path)
                    .map(|dir| candidate(&dir, name))
                    .find(|p| is_executable(p))
            })
        })
        .or_else(|| {
            EXTRA_DIRS
                .iter()
                .map(|dir| candidate(Path::new(dir), name))
                .find(|p| is_executable(p))
        })?;
    if let Ok(mut c) = cache().lock() {
        c.insert(name.to_string(), found.clone());
    }
    Some(found)
}

/// What to tell the user to install. `ffprobe` ships inside the ffmpeg
/// package, so it must not send them looking for a package called "ffprobe".
fn install_hint(name: &str) -> &'static str {
    match name {
        "ffmpeg" | "ffprobe" => {
            if cfg!(target_os = "macos") {
                "install it with `brew install ffmpeg`"
            } else if cfg!(target_os = "windows") {
                "install it with `winget install ffmpeg`, then restart the app so it sees PATH"
            } else {
                "install it with your package manager (Debian/Ubuntu: `apt install ffmpeg`)"
            }
        }
        "aubio" => {
            if cfg!(target_os = "macos") {
                "install it with `brew install aubio`"
            } else if cfg!(target_os = "windows") {
                "aubio ships no Windows build — set NDISC_TOOL_AUBIO to one you built"
            } else {
                "install it with your package manager (Debian/Ubuntu: `apt install aubio-tools`)"
            }
        }
        _ => "install it and make sure it is on PATH",
    }
}

/// The message shown when a tool cannot be found. It names the directories
/// actually searched, because on macOS the interesting case is a user who HAS
/// installed the tool and needs to see that the app looked somewhere else.
pub fn not_found_message(name: &str) -> String {
    let mut msg = format!("{name} not found — {}", install_hint(name));
    if !EXTRA_DIRS.is_empty() {
        msg.push_str(&format!(
            ". Searched PATH and {}. If it is installed somewhere else, set NDISC_TOOL_{}=/full/path/to/{name}",
            EXTRA_DIRS.join(", "),
            name.to_uppercase(),
        ));
    }
    msg
}

/// Spawn flag that stops Windows giving each child its own console window.
///
/// Every tool resolved here is a console program, so without this Windows
/// creates a console per spawn: it flashes over the app and takes focus. A pass
/// that shells out once per file then looks exactly like the window redrawing
/// itself in a loop — which is how this same fault was first reported against
/// `gtrack`, and it cost a while to recognise as a subprocess problem rather
/// than a UI one. Nothing to suppress on the other platforms.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `Command::new`, minus the console window on Windows. Every spawn in this
/// module and its callers should go through here rather than `Command::new`.
pub fn quiet_command<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// A `Command` for `name` with its path already resolved, or a message fit to
/// show the user. Call sites keep their own failure handling for everything
/// that can go wrong *after* a successful spawn.
///
/// `allow(dead_code)` because this module is vendored across three apps that
/// use different parts of it: nplay and nsmpl call this, while ntree's spawn
/// sites sit in functions returning outcome enums rather than `Result`, so it
/// wraps `resolve` in its own infallible `tool_cmd` instead. Unused here is
/// expected, not rot.
#[allow(dead_code)]
pub fn command(name: &str) -> Result<Command, String> {
    match resolve(name) {
        Some(path) => Ok(quiet_command(path)),
        None => Err(not_found_message(name)),
    }
}

/// What one tool reported about itself: where it resolved, and which build it
/// is. Both parts matter and for different reasons — the path answers "is the
/// app even looking at the binary I installed?", which is the macOS PATH
/// problem this module exists for, and the version answers "is this the same
/// toolchain as the other box?", which is the one it did not.
///
/// The second question has a history. ntree cut clips with
/// `ffmpeg -ss <n> -i …` for five releases without complaint, then started
/// failing on most of a library the day the host moved to ffmpeg 9 — the code
/// identical, the files identical, only the binary changed. Nothing in the app
/// could say which ffmpeg it had just used, so the first useful fact took a
/// reproduction to establish. This type is so the next one does not.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolVersion {
    pub name: String,
    /// None when the tool did not resolve at all.
    pub path: Option<PathBuf>,
    /// None when it resolved but would not say which build it is.
    pub version: Option<String>,
}

impl ToolVersion {
    /// One line fit to show a user or paste into a report:
    /// `ffmpeg 9.1 (/opt/homebrew/bin/ffmpeg)`. Never panics and never lies —
    /// a tool that did not resolve says so rather than reading as a blank.
    ///
    /// `allow(dead_code)` for the same reason as `command` below: this module
    /// is vendored across three apps and they use different parts of it. Only
    /// ntree renders this line today, so unused in the other two is expected
    /// rather than rot.
    #[allow(dead_code)]
    pub fn line(&self) -> String {
        match (&self.version, &self.path) {
            (Some(v), Some(p)) => format!("{} {v} ({})", self.name, p.display()),
            (None, Some(p)) => format!("{} (version unknown) ({})", self.name, p.display()),
            _ => format!("{} not found", self.name),
        }
    }
}

/// Successful version reads only, same rule as `cache()` and for the same
/// reason: a tool installed mid-session must be picked up without a restart.
fn version_cache() -> &'static Mutex<HashMap<String, String>> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The version token out of a tool's banner: `ffmpeg version 9.1 Copyright…`
/// gives `9.1`, and Debian's `ffmpeg version 8.0.1-3ubuntu2 Copyright…` gives
/// the whole `8.0.1-3ubuntu2`, which is what you want — the distro revision is
/// half the answer to "which build is this".
///
/// Strict on purpose: no `version` word, no answer. An earlier draft returned
/// the first line whole when it did not fit the shape, on the principle that
/// evidence should not be discarded — and `aubio -version`, which aubio does
/// not understand, duly printed its usage text, which the UI then showed as
/// `aubio usage: aubio [-h] [-V] …`. That principle belongs to error
/// reporting, where any line of the tool beats none. A version field is
/// different: a usage dump is not a version, and "unknown" is the honest
/// answer. The path is reported either way, and the path is the actionable
/// half.
fn parse_version(line: &str) -> Option<String> {
    let mut words = line.trim().split_whitespace();
    while let Some(w) = words.next() {
        if w.eq_ignore_ascii_case("version") {
            if let Some(v) = words.next() {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// Ask a resolved binary which build it is.
///
/// Two flags, because the tools this module resolves disagree: ffmpeg and
/// ffprobe answer `-version`, aubio answers `--version`. Trying both in turn
/// beats a per-tool table that goes stale the moment a fourth tool is added.
///
/// BOTH flags are always tried, and a flag the tool rejects is simply one that
/// yielded no version — never a stopping point. aubio answers `-version` with
/// a usage message, so a loop that took the first flag to produce *output*
/// would report the usage text and never reach `--version`, which works.
///
/// Output is read from stdout, then stderr — some builds announce themselves
/// on the latter — and the exit status is deliberately not required to be
/// success: what matters is whether it named a version.
///
/// No timeout here, unlike the real work. `-version` prints a constant and
/// exits; a build that hangs on it is a build that will hang on everything,
/// and the machinery to kill it lives in the apps rather than this module.
/// Call this once and keep the answer, not once per render.
fn query_version(path: &Path) -> Option<String> {
    for flag in ["-version", "--version"] {
        let Ok(out) = quiet_command(path).arg(flag).output() else {
            continue;
        };
        for stream in [&out.stdout, &out.stderr] {
            let text = String::from_utf8_lossy(stream);
            if let Some(v) = text
                .lines()
                .find(|l| !l.trim().is_empty())
                .and_then(parse_version)
            {
                return Some(v);
            }
        }
    }
    None
}

/// Where `name` resolved and which build it is. Safe to call for a tool that
/// is not installed: the result says so.
pub fn tool_version(name: &str) -> ToolVersion {
    let Some(path) = resolve(name) else {
        return ToolVersion { name: name.to_string(), path: None, version: None };
    };
    if let Some(v) = version_cache().lock().ok().and_then(|c| c.get(name).cloned()) {
        return ToolVersion { name: name.to_string(), path: Some(path), version: Some(v) };
    }
    let version = query_version(&path);
    if let (Some(v), Ok(mut c)) = (&version, version_cache().lock()) {
        c.insert(name.to_string(), v.clone());
    }
    ToolVersion { name: name.to_string(), path: Some(path), version }
}

/// The same for several tools. Each app passes the ones it actually spawns —
/// ntree ffmpeg and ffprobe, nplay ffmpeg and aubio, nsmpl all three — so a
/// tool an app never uses is never reported as missing from it.
#[allow(dead_code)]
pub fn tool_versions(names: &[&str]) -> Vec<ToolVersion> {
    names.iter().map(|n| tool_version(n)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // `sh` is on PATH on every unix, so this asserts real resolution rather
    // than mocking one.
    #[cfg(unix)]
    #[test]
    fn resolves_a_binary_that_exists() {
        let p = resolve("sh").expect("sh should resolve on unix");
        assert!(p.is_absolute(), "resolved path must be absolute: {p:?}");
        assert!(is_executable(&p));
    }

    #[test]
    fn missing_binary_resolves_to_none() {
        assert!(resolve("ndisc-definitely-not-a-real-binary").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn env_override_wins_over_path() {
        // Safety: single-threaded within this test; the var is unique to it.
        std::env::set_var("NDISC_TOOL_NDISCTESTTOOL", "/bin/sh");
        let p = resolve("ndisctesttool").expect("override should resolve");
        assert_eq!(p, PathBuf::from("/bin/sh"));
        std::env::remove_var("NDISC_TOOL_NDISCTESTTOOL");
    }

    #[test]
    fn message_names_the_package_not_the_binary() {
        // ffprobe ships inside ffmpeg; pointing at a package called "ffprobe"
        // would send the user somewhere that does not exist.
        assert!(not_found_message("ffprobe").contains("ffmpeg"));
    }

    #[test]
    fn version_token_comes_out_of_the_banner() {
        // The three shapes these tools actually print.
        assert_eq!(
            parse_version("ffmpeg version 9.1 Copyright (c) 2000-2026 the FFmpeg developers"),
            Some("9.1".to_string())
        );
        assert_eq!(parse_version("aubio version 0.4.9"), Some("0.4.9".to_string()));
        // A distro revision is half the answer to "which build is this", so it
        // is kept whole rather than trimmed back to 8.0.1.
        assert_eq!(
            parse_version("ffmpeg version 8.0.1-3ubuntu2 Copyright (c) 2000-2025"),
            Some("8.0.1-3ubuntu2".to_string())
        );
    }

    #[test]
    fn a_banner_that_names_no_version_yields_none() {
        // The one that caught this: aubio does not understand `-version` and
        // prints its usage instead. Showing that as the version is worse than
        // showing nothing, and it also hid the fact that `--version` works.
        assert_eq!(parse_version("usage: aubio [-h] [-V] ..."), None);
        assert_eq!(parse_version("some-tool 1.2.3"), None);
        assert_eq!(parse_version("   "), None);
        assert_eq!(parse_version(""), None);
        // "version" as the last word promises a token that never comes.
        assert_eq!(parse_version("tool version"), None);
    }

    #[test]
    fn a_missing_tool_says_so_rather_than_reading_blank() {
        let tv = tool_version("ndisc-definitely-not-a-real-binary");
        assert!(tv.path.is_none() && tv.version.is_none());
        assert!(tv.line().ends_with("not found"), "{}", tv.line());
    }

    /// What this machine would put on a failure report. Ignored by default —
    /// it needs the real tools installed — but it is the only check that
    /// proves the whole path end to end, and it is the one to run when a box
    /// behaves differently from another:
    /// `cargo test -p ntree --lib -- --ignored --nocapture reports_this_box`.
    #[test]
    #[ignore]
    fn reports_this_box() {
        for t in tool_versions(&["ffmpeg", "ffprobe", "aubio"]) {
            println!("{}", t.line());
        }
    }

    /// `sh --version` prints a banner on every unix worth the name, so this
    /// exercises the real spawn-and-parse path rather than mocking it.
    #[cfg(unix)]
    #[test]
    fn a_real_binary_reports_a_path_and_usually_a_version() {
        let tv = tool_version("sh");
        assert!(tv.path.as_ref().is_some_and(|p| p.is_absolute()), "{tv:?}");
        assert!(tv.line().starts_with("sh "), "{}", tv.line());
    }
}
