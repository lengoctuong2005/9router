use std::collections::{BTreeMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::activity::{
    added_lines_diff, detect_test_weakening,
    find_locked_test_hit, is_override_active, is_test_file_path, is_verify_command,
    mark_session_edit, normalize_loop_path, read_parsed_loop_state, record_verify_outcome,
    red_first_enabled, redact_text, remove_zero_progress_rollback_checkpoints, utc_now_iso,
    write_activity_entry, DETAIL_LIMIT,
};
use crate::http::{post_api, request_api_pooled};
use crate::json::{self, JsonValue};
use crate::sha256::Sha256;
use crate::shell::{classify_shell_effect, parse_shell_targets, shlex_split, ShellEffect};

pub const MAX_FILE_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_READ_LIMIT: usize = 2000;
pub const DEFAULT_READ_LIMIT: usize = 200;
pub const MAX_LINE_LENGTH: usize = 2000;
pub const READ_CHAR_BUDGET: usize = 100_000;
pub const OUTPUT_GUARD_MAX_BYTES: usize = 16 * 1024;
pub const MINIFIED_LINE_THRESHOLD: usize = 2000;
const SYNTAX_CHECK_TIMEOUT_MS: u64 = 1500;
const BOARD_TIMEOUT_MS: u64 = 400;

#[cfg(target_os = "linux")]
const O_NOFOLLOW_FLAG: i32 = 0o400000;
#[cfg(not(target_os = "linux"))]
const O_NOFOLLOW_FLAG: i32 = 0;

#[cfg(target_os = "linux")]
const O_NONBLOCK_FLAG: i32 = 0o4000;
#[cfg(not(target_os = "linux"))]
const O_NONBLOCK_FLAG: i32 = 0;

const DEFAULT_FORBIDDEN_DIRS: &[&str] = &[
    "/etc",
    "/bin",
    "/sbin",
    "/usr",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/root",
    "/lib",
    "/lib64",
    "/run",
    "/var/run",
    "~/.ssh",
    "~/.gnupg",
    "~/.aws",
];

struct SandboxConfig {
    enabled: bool,
    allowed_workspaces: Vec<String>,
    forbidden_directories: Vec<String>,
}

enum OwnedComp {
    Root,
    Cur,
    Parent,
    Normal(std::ffi::OsString),
}

#[derive(Debug)]
pub struct ToolCallError {
    pub message: String,
    pub details: JsonValue,
}

impl ToolCallError {
    pub fn simple(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            details: JsonValue::Null,
        }
    }

    pub fn with_details(message: impl Into<String>, details: JsonValue) -> Self {
        Self {
            message: message.into(),
            details,
        }
    }
}

fn s(v: &str) -> JsonValue {
    JsonValue::str_val(v)
}

fn expand_home_and_vars(raw: &str) -> String {
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    let mut out_s = if raw == "~" {
        home
    } else if let Some(rest) = raw.strip_prefix("~/") {
        format!("{}/{}", home.trim_end_matches('/'), rest)
    } else {
        raw.to_string()
    };
    if out_s.contains('$') {
        let bytes = out_s.as_bytes();
        let mut out = String::with_capacity(out_s.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'$' && i + 1 < bytes.len() {
                if bytes[i + 1] == b'{' {
                    if let Some(end) = bytes[i + 2..].iter().position(|&b| b == b'}') {
                        if let Ok(k) = std::str::from_utf8(&bytes[i + 2..i + 2 + end]) {
                            if let Ok(v) = env::var(k) {
                                out.push_str(&v);
                                i = i + 2 + end + 1;
                                continue;
                            }
                        }
                    }
                } else if bytes[i + 1].is_ascii_alphanumeric() || bytes[i + 1] == b'_' {
                    let mut j = i + 1;
                    while j < bytes.len()
                        && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_')
                    {
                        j += 1;
                    }
                    if let Ok(k) = std::str::from_utf8(&bytes[i + 1..j]) {
                        if let Ok(v) = env::var(k) {
                            out.push_str(&v);
                            i = j;
                            continue;
                        }
                    }
                }
            }
            let ch = out_s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out_s = out;
    }
    out_s
}

fn push_path_components(p: &Path, into: &mut Vec<OwnedComp>) {
    for c in p.components() {
        match c {
            Component::RootDir => into.push(OwnedComp::Root),
            Component::CurDir => into.push(OwnedComp::Cur),
            Component::ParentDir => into.push(OwnedComp::Parent),
            Component::Normal(seg) => into.push(OwnedComp::Normal(seg.to_os_string())),
            Component::Prefix(pref) => into.push(OwnedComp::Normal(pref.as_os_str().to_os_string())),
        }
    }
}

pub fn resolve_path_non_strict(raw: &str, cwd: &Path) -> Result<PathBuf, &'static str> {
    let expanded = expand_home_and_vars(raw);
    let p = Path::new(&expanded);
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    };

    let mut initial = Vec::new();
    push_path_components(&joined, &mut initial);
    let mut queue: VecDeque<OwnedComp> = initial.into();
    let mut res = PathBuf::new();
    let mut hops: usize = 0;

    while let Some(comp) = queue.pop_front() {
        match comp {
            OwnedComp::Root => {
                res = PathBuf::from("/");
            }
            OwnedComp::Cur => {}
            OwnedComp::Parent => {
                res.pop();
            }
            OwnedComp::Normal(seg) => {
                res.push(&seg);
                if let Ok(meta) = fs::symlink_metadata(&res) {
                    if meta.file_type().is_symlink() {
                        if hops >= 40 {
                            return Err("symlink loop detected");
                        }
                        let target = fs::read_link(&res).map_err(|_| "failed to read symlink")?;
                        hops += 1;
                        if target.is_absolute() {
                            res = PathBuf::from("/");
                        } else {
                            res.pop();
                        }
                        let mut target_parts = Vec::new();
                        push_path_components(&target, &mut target_parts);
                        for part in target_parts.into_iter().rev() {
                            queue.push_front(part);
                        }
                    }
                }
            }
        }
    }
    Ok(res)
}

fn gemini_root() -> PathBuf {
    env::var("GEMINI_SYSTEM_ROOT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
            PathBuf::from(home).join(".gemini")
        })
}

fn load_sandbox_config(root: &Path) -> Result<SandboxConfig, ()> {
    let security_dir = root.join("security");
    let json_path = env::var("SANDBOX_CONFIG_PATH")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| security_dir.join("sandbox.json"));
    let yaml_path = security_dir.join("sandbox.yaml");

    if !json_path.exists() {
        if yaml_path.exists() {
            return Err(());
        }
        return Ok(SandboxConfig {
            enabled: true,
            allowed_workspaces: Vec::new(),
            forbidden_directories: Vec::new(),
        });
    }

    let raw = fs::read_to_string(&json_path).map_err(|_| ())?;
    let trimmed = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let parsed = json::parse(trimmed).map_err(|_| ())?;
    let sandbox = parsed.get("sandbox").ok_or(())?;
    if !matches!(sandbox, JsonValue::Object(_)) {
        return Err(());
    }

    let enabled = match sandbox.get("enabled") {
        None => true,
        Some(JsonValue::Bool(b)) => *b,
        Some(_) => return Err(()),
    };

    let parse_str_list = |key: &str| -> Result<Vec<String>, ()> {
        match sandbox.get(key) {
            None => Ok(Vec::new()),
            Some(JsonValue::Array(arr)) => {
                let mut out = Vec::with_capacity(arr.len());
                for item in arr {
                    let item_s = item.as_str().ok_or(())?;
                    if item_s.is_empty() {
                        return Err(());
                    }
                    out.push(item_s.to_string());
                }
                Ok(out)
            }
            Some(_) => Err(()),
        }
    };

    Ok(SandboxConfig {
        enabled,
        allowed_workspaces: parse_str_list("allowed_workspaces")?,
        forbidden_directories: parse_str_list("forbidden_directories")?,
    })
}

fn is_protected_config(filename: &str) -> bool {
    matches!(
        filename,
        "package.json"
            | "tsconfig.json"
            | ".eslintrc"
            | ".eslintrc.js"
            | ".eslintrc.json"
            | "next.config.js"
            | "next.config.mjs"
            | "next.config.ts"
            | "vite.config.ts"
            | "vite.config.js"
            | "webpack.config.js"
            | "tailwind.config.js"
            | "tailwind.config.ts"
            | ".env"
            | ".env.local"
            | ".env.production"
            | ".vault-key"
            | "INVARIANTS.md"
    )
}

fn check_no_symlink_target_kind(path: &Path, allow_dir: bool) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("Symlink target rejected: {}", path.display()));
            }
            if !meta.file_type().is_file() && !(allow_dir && meta.file_type().is_dir()) {
                return Err(format!("Non-regular file rejected: {}", path.display()));
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Cannot stat target {}: {}", path.display(), err)),
    }
}

fn check_no_symlink_target(path: &Path) -> Result<(), String> {
    check_no_symlink_target_kind(path, false)
}

fn validate_sandbox_path(
    raw_path: &str,
    cwd_raw: Option<&str>,
    allow_dir: bool,
    is_write: bool,
) -> Result<(PathBuf, PathBuf), String> {
    if raw_path.trim().is_empty() || raw_path.contains('\0') {
        return Err("Invalid empty or NUL file path".to_string());
    }
    if raw_path.to_ascii_lowercase().contains(".vault-key") {
        return Err("[BLOCK] Access to .vault-key is forbidden.".to_string());
    }

    let cwd_fallback = env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/tmp".to_string());
    let cwd_str = cwd_raw
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
        .unwrap_or(&cwd_fallback);
    let cwd_expanded = expand_home_and_vars(cwd_str);
    let cwd_canon = fs::canonicalize(&cwd_expanded)
        .map_err(|_| "[BLOCK] Invalid working directory".to_string())?;
    if !cwd_canon.is_dir() {
        return Err("[BLOCK] Working directory is not a directory".to_string());
    }

    let raw_expanded = expand_home_and_vars(raw_path.trim());
    let raw_joined = if Path::new(&raw_expanded).is_absolute() {
        PathBuf::from(&raw_expanded)
    } else {
        cwd_canon.join(&raw_expanded)
    };
    check_no_symlink_target_kind(&raw_joined, allow_dir)?;

    let target = resolve_path_non_strict(raw_path.trim(), &cwd_canon)
        .map_err(|e| format!("[BLOCK] Path resolution failed: {}", e))?;
    check_no_symlink_target_kind(&target, allow_dir)?;

    let target_str = target.to_string_lossy();
    let filename = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if filename == ".vault-key" || target_str.to_ascii_lowercase().contains(".vault-key") {
        return Err("[BLOCK] .vault-key is strictly protected.".to_string());
    }

    let sandbox_cfg = load_sandbox_config(&gemini_root())
        .map_err(|_| "[BLOCK] Invalid sandbox configuration".to_string())?;
    let allowed_resolved: Vec<PathBuf> = sandbox_cfg
        .allowed_workspaces
        .iter()
        .map(|p| resolve_path_non_strict(p, &cwd_canon))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "[BLOCK] Invalid allowed workspace in sandbox configuration".to_string())?;

    if let Ok(ws_env) = env::var("NINEROUTER_WORKSPACE_ROOT") {
        let ws_trimmed = ws_env.trim();
        if !ws_trimmed.is_empty() {
            let ws_canon = fs::canonicalize(expand_home_and_vars(ws_trimmed))
                .map_err(|_| "[BLOCK] Invalid NINEROUTER_WORKSPACE_ROOT".to_string())?;
            if !target.starts_with(&ws_canon)
                && !allowed_resolved.iter().any(|p| target.starts_with(p))
            {
                return Err(format!(
                    "[BLOCK] Target outside NINEROUTER_WORKSPACE_ROOT: {}",
                    target.display()
                ));
            }
        }
    }
    if cwd_canon == Path::new("/") {
        return Err("[BLOCK] Root directory is forbidden as working directory".to_string());
    }
    for default_forbidden in DEFAULT_FORBIDDEN_DIRS {
        let f_resolved = resolve_path_non_strict(default_forbidden, &cwd_canon)
            .map_err(|_| "[BLOCK] Invalid default forbidden directory".to_string())?;
        if (target.starts_with(&f_resolved) || cwd_canon.starts_with(&f_resolved))
            && !(sandbox_cfg.enabled && allowed_resolved.iter().any(|p| target.starts_with(p)))
        {
            return Err(format!(
                "[BLOCK] Target or cwd is in a protected system directory: {}",
                target.display()
            ));
        }
    }

    if sandbox_cfg.enabled {
        if !target.starts_with(&cwd_canon) && !allowed_resolved.iter().any(|p| target.starts_with(p))
        {
            return Err(format!(
                "[BLOCK] Target outside workspace/sandbox: {}",
                target.display()
            ));
        }
        for forbidden in &sandbox_cfg.forbidden_directories {
            let f_resolved = resolve_path_non_strict(forbidden, &cwd_canon)
                .map_err(|_| "[BLOCK] Invalid forbidden directory in sandbox configuration".to_string())?;
            if target.starts_with(&f_resolved) {
                return Err(format!(
                    "[BLOCK] Target is in a forbidden directory: {}",
                    target.display()
                ));
            }
        }
        if !allowed_resolved.is_empty() && !allowed_resolved.iter().any(|p| target.starts_with(p)) {
            return Err("[BLOCK] Target is outside configured allowed workspaces.".to_string());
        }
    }

    if is_write
        && is_protected_config(&filename)
        && env::var("GEMINI_ALLOW_PROTECTED_CONFIG").ok().as_deref() != Some("1")
    {
        return Err(format!(
            "[BLOCK] Protected config '{}' requires GEMINI_ALLOW_PROTECTED_CONFIG=1.",
            filename
        ));
    }

    Ok((target, cwd_canon))
}

fn validate_target_path(
    raw_path: &str,
    cwd_raw: Option<&str>,
    is_write: bool,
) -> Result<(PathBuf, PathBuf), String> {
    validate_sandbox_path(raw_path, cwd_raw, false, is_write)
}

fn validate_dir_or_file_path(
    raw_path: &str,
    cwd_raw: Option<&str>,
) -> Result<(PathBuf, PathBuf), String> {
    validate_sandbox_path(raw_path, cwd_raw, true, false)
}

fn validate_cwd_only(cwd_raw: Option<&str>) -> Result<PathBuf, String> {
    let (_, cwd_canon) = validate_sandbox_path(".", cwd_raw, true, false)?;
    Ok(cwd_canon)
}

fn read_regular_bytes(target: &Path) -> Result<(Vec<u8>, u32), String> {
    check_no_symlink_target(target)?;
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    opts.custom_flags(O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
    let mut file = opts
        .open(target)
        .map_err(|e| format!("Failed to open {}: {}", target.display(), e))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat {}: {}", target.display(), e))?;
    if !meta.file_type().is_file() {
        return Err(format!("Non-regular file rejected: {}", target.display()));
    }
    if meta.len() > MAX_FILE_BYTES as u64 {
        return Err(format!(
            "File exceeds {} byte limit ({} bytes): {}",
            MAX_FILE_BYTES,
            meta.len(),
            target.display()
        ));
    }
    #[cfg(unix)]
    let mode = meta.permissions().mode() & 0o7777;
    #[cfg(not(unix))]
    let mode = 0o644;

    let mut out = Vec::with_capacity(meta.len().min(65536) as usize);
    let mut buf = [0u8; 8192];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n > MAX_FILE_BYTES {
                    return Err(format!(
                        "File exceeds {} byte limit: {}",
                        MAX_FILE_BYTES,
                        target.display()
                    ));
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("Failed reading {}: {}", target.display(), e)),
        }
    }
    Ok((out, mode))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.finalize_hex()
}

fn is_likely_binary(raw: &[u8]) -> bool {
    let sample = &raw[..raw.len().min(4096)];
    if sample.is_empty() {
        return false;
    }
    if sample.starts_with(&[0xFF, 0xFE]) || sample.starts_with(&[0xFE, 0xFF]) {
        return false;
    }
    if sample.contains(&0) {
        return true;
    }
    if std::str::from_utf8(sample).is_err() {
        let mut valid_prefix = sample.len();
        while valid_prefix > 0 && valid_prefix + 4 > sample.len() {
            if std::str::from_utf8(&sample[..valid_prefix]).is_ok() {
                return false;
            }
            valid_prefix -= 1;
        }
        return true;
    }
    false
}

struct DecodedFile {
    text: String,
    has_bom: bool,
    has_crlf: bool,
}

fn decode_text_bytes(raw: &[u8], path: &Path) -> Result<DecodedFile, String> {
    if raw.starts_with(&[0xFF, 0xFE]) || raw.starts_with(&[0xFE, 0xFF]) {
        if raw.len() > MAX_FILE_BYTES {
            return Err(format!("UTF-16 file too large: {}", path.display()));
        }
        let le = raw.starts_with(&[0xFF, 0xFE]);
        let body = &raw[2..];
        if body.len() % 2 != 0 {
            return Err(format!("Binary or truncated UTF-16 file rejected: {}", path.display()));
        }
        let mut u16s = Vec::with_capacity(body.len() / 2);
        for chunk in body.chunks_exact(2) {
            let val = if le {
                u16::from_le_bytes([chunk[0], chunk[1]])
            } else {
                u16::from_be_bytes([chunk[0], chunk[1]])
            };
            u16s.push(val);
        }
        let text = String::from_utf16(&u16s)
            .map_err(|_| format!("Invalid UTF-16 sequence in {}", path.display()))?;
        let has_crlf = text.contains("\r\n");
        let norm = text.replace("\r\n", "\n");
        return Ok(DecodedFile {
            text: norm,
            has_bom: false,
            has_crlf,
        });
    }
    if is_likely_binary(raw) {
        return Err(format!(
            "Binary file rejected ({} bytes): {}",
            raw.len(),
            path.display()
        ));
    }
    let has_bom = raw.starts_with(&[0xEF, 0xBB, 0xBF]);
    let slice = if has_bom { &raw[3..] } else { raw };
    let text = String::from_utf8(slice.to_vec())
        .map_err(|_| format!("Non-UTF-8 file rejected: {}", path.display()))?;
    let has_crlf = text.contains("\r\n");
    let norm = if has_crlf {
        text.replace("\r\n", "\n")
    } else {
        text
    };
    Ok(DecodedFile {
        text: norm,
        has_bom,
        has_crlf,
    })
}

pub fn has_lone_utf16_surrogate(bytes: &[u8]) -> bool {
    for w in bytes.windows(3) {
        if w[0] == 0xED && (0xA0..=0xBF).contains(&w[1]) && (0x80..=0xBF).contains(&w[2]) {
            return true;
        }
    }
    let mut i = 0;
    while i + 6 <= bytes.len() {
        if bytes[i] == b'\\' && bytes[i + 1] == b'u' {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 2..i + 6]) {
                if let Ok(code) = u16::from_str_radix(hex, 16) {
                    if (0xD800..=0xDBFF).contains(&code) {
                        let paired = if i + 12 <= bytes.len()
                            && bytes[i + 6] == b'\\'
                            && bytes[i + 7] == b'u'
                        {
                            std::str::from_utf8(&bytes[i + 8..i + 12])
                                .ok()
                                .and_then(|h| u16::from_str_radix(h, 16).ok())
                                .is_some_and(|low| (0xDC00..=0xDFFF).contains(&low))
                        } else {
                            false
                        };
                        if !paired {
                            return true;
                        }
                        i += 12;
                        continue;
                    } else if (0xDC00..=0xDFFF).contains(&code) {
                        return true;
                    }
                }
            }
        }
        i += 1;
    }
    false
}

fn is_alnum_dash_underscore(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn scan_quoted_kv_value(rest: &[u8], allow_any_non_ws: bool) -> Option<usize> {
    let mut j = 0;
    while j < rest.len() && rest[j].is_ascii_whitespace() {
        j += 1;
    }
    if j >= rest.len() || (rest[j] != b':' && rest[j] != b'=') {
        return None;
    }
    j += 1;
    while j < rest.len() && rest[j].is_ascii_whitespace() {
        j += 1;
    }
    if j >= rest.len() || (rest[j] != b'\'' && rest[j] != b'"') {
        return None;
    }
    let quote = rest[j];
    j += 1;
    let val_start = j;
    while j < rest.len() {
        let b = rest[j];
        if b == quote {
            return Some(j - val_start);
        }
        if b == b'\n' || b == b'\r' {
            return None;
        }
        if allow_any_non_ws && b.is_ascii_whitespace() {
            return None;
        }
        if !allow_any_non_ws
            && !is_alnum_dash_underscore(b)
            && !matches!(b, b'+' | b'/' | b'=')
        {
            return None;
        }
        j += 1;
    }
    None
}

fn match_kv_secret(bytes: &[u8], i: usize) -> Option<&'static str> {
    let api_keys: &[&[u8]] = &[b"api_key", b"api-key", b"apikey"];
    for kw in api_keys {
        if bytes[i..].len() > kw.len() && bytes[i..i + kw.len()].eq_ignore_ascii_case(kw) {
            if let Some(val_len) = scan_quoted_kv_value(&bytes[i + kw.len()..], false) {
                if val_len >= 20 {
                    return Some("API Key");
                }
            }
        }
    }
    let secret_keys: &[&[u8]] = &[b"password", b"passwd", b"secret", b"token"];
    for kw in secret_keys {
        if bytes[i..].len() > kw.len() && bytes[i..i + kw.len()].eq_ignore_ascii_case(kw) {
            if let Some(val_len) = scan_quoted_kv_value(&bytes[i + kw.len()..], true) {
                if val_len >= 8 {
                    return Some("Secret/Token");
                }
            }
        }
    }
    None
}

pub fn scan_secrets_in_text(text: &str) -> Option<&'static str> {
    let bytes = text.as_bytes();
    let len = bytes.len();
    for i in 0..len {
        let rest = &bytes[i..];
        if rest.len() >= 39
            && rest[..4].eq_ignore_ascii_case(b"AIza")
            && rest[4..39].iter().all(|&b| is_alnum_dash_underscore(b))
        {
            return Some("Google API Key");
        }
        if rest.len() >= 20
            && (rest[..4].eq_ignore_ascii_case(b"AKIA") || rest[..4].eq_ignore_ascii_case(b"ASIA"))
            && rest[4..20]
                .iter()
                .all(|&b| b.is_ascii_alphabetic() || b.is_ascii_digit())
        {
            return Some("AWS Access Key ID");
        }
        if rest.len() >= 40
            && rest[..4].eq_ignore_ascii_case(b"ghp_")
            && rest[4..40].iter().all(|&b| b.is_ascii_alphanumeric())
        {
            return Some("GitHub PAT");
        }
        if rest.len() >= 40
            && matches!(
                rest.get(..4).map(|s| s.to_ascii_lowercase()).as_deref(),
                Some(b"gho_" | b"ghu_" | b"ghs_" | b"ghr_")
            )
            && rest[4..40].iter().all(|&b| b.is_ascii_alphanumeric())
        {
            return Some("GitHub Token");
        }
        if rest.len() >= 93
            && rest[..11].eq_ignore_ascii_case(b"github_pat_")
            && rest[11..93]
                .iter()
                .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Some("GitHub Fine-Grained PAT");
        }
        if rest.len() >= 56
            && rest[..8].eq_ignore_ascii_case(b"sk-proj-")
            && rest[8..56].iter().all(|&b| is_alnum_dash_underscore(b))
        {
            return Some("OpenAI Project Key");
        }
        if rest.len() >= 51
            && (rest[..11].eq_ignore_ascii_case(b"sk-svcacct-")
                || rest[..9].eq_ignore_ascii_case(b"sk-admin-"))
        {
            let prefix_len = if rest[..11].eq_ignore_ascii_case(b"sk-svcacct-") {
                11
            } else {
                9
            };
            if rest.len() >= prefix_len + 40
                && rest[prefix_len..prefix_len + 40]
                    .iter()
                    .all(|&b| is_alnum_dash_underscore(b))
            {
                return Some("OpenAI Service Key");
            }
        }
        if rest.len() >= 51
            && rest[..3].eq_ignore_ascii_case(b"sk-")
            && rest[3..23].iter().all(|&b| b.is_ascii_alphanumeric())
            && rest[23..31].eq_ignore_ascii_case(b"T3BlbkFJ")
            && rest[31..51].iter().all(|&b| b.is_ascii_alphanumeric())
        {
            return Some("OpenAI Legacy Key");
        }
        if rest.len() >= 90
            && rest[..7].eq_ignore_ascii_case(b"sk-ant-")
            && (rest[7..].starts_with(b"api")
                || rest[7..].starts_with(b"API")
                || rest[7..].starts_with(b"admin")
                || rest[7..].starts_with(b"ADMIN"))
        {
            let after_kind = if rest[7..10].eq_ignore_ascii_case(b"api") {
                10
            } else {
                12
            };
            if rest.len() >= after_kind + 83
                && rest[after_kind].is_ascii_digit()
                && rest[after_kind + 1].is_ascii_digit()
                && rest[after_kind + 2] == b'-'
                && rest[after_kind + 3..after_kind + 83]
                    .iter()
                    .all(|&b| is_alnum_dash_underscore(b))
            {
                return Some("Anthropic API Key");
            }
        }
        if rest.len() >= 37
            && rest[..3].eq_ignore_ascii_case(b"hf_")
            && rest[3..37].iter().all(|&b| b.is_ascii_alphanumeric())
        {
            return Some("HuggingFace Token");
        }
        if rest.len() >= 28
            && matches!(rest[0].to_ascii_lowercase(), b's' | b'r' | b'p')
            && rest[1].eq_ignore_ascii_case(&b'k')
            && (rest[2] == b'_' || rest[2] == b'-')
            && (rest[3..7].eq_ignore_ascii_case(b"live") || rest[3..7].eq_ignore_ascii_case(b"test"))
            && (rest[7] == b'_' || rest[7] == b'-')
            && rest[8..28].iter().all(|&b| b.is_ascii_alphanumeric())
        {
            return Some("Stripe Key");
        }
        if rest.len() >= 27 && rest[..11].eq_ignore_ascii_case(b"-----BEGIN ") {
            let after = &rest[11..];
            let prefixes: &[&[u8]] = &[
                b"",
                b"RSA ",
                b"EC ",
                b"DSA ",
                b"OPENSSH ",
                b"ENCRYPTED ",
                b"PGP ",
            ];
            for p in prefixes {
                if after.len() >= p.len() + 16 && after[..p.len()].eq_ignore_ascii_case(p) {
                    let tail = &after[p.len()..];
                    if (tail.len() >= 16 && tail[..16].eq_ignore_ascii_case(b"PRIVATE KEY-----"))
                        || (tail.len() >= 22
                            && tail[..22].eq_ignore_ascii_case(b"PRIVATE KEY BLOCK-----"))
                    {
                        return Some("Private Key");
                    }
                }
            }
        }
        if rest.len() >= 10 && rest[..6].eq_ignore_ascii_case(b"bearer") {
            let mut j = 6;
            while j < rest.len() && rest[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > 6 && rest[j..].starts_with(b"eyJ") {
                let mut k = j + 3;
                while k < rest.len()
                    && (rest[k].is_ascii_alphanumeric()
                        || rest[k] == b'-'
                        || rest[k] == b'_'
                        || rest[k] == b'='
                        || rest[k] == b'.')
                {
                    k += 1;
                }
                if k > j + 12 && rest[j..k].contains(&b'.') {
                    return Some("JWT Bearer Token");
                }
            }
        }
        if rest.len() >= 24 && rest.starts_with(b"eyJ") && (i == 0 || !is_alnum_dash_underscore(bytes[i - 1])) {
            let mut dots = 0usize;
            let mut k = 0usize;
            let mut part_len = 0usize;
            let mut valid = true;
            while k < rest.len() {
                let b = rest[k];
                if b == b'.' {
                    if part_len < 4 {
                        valid = false;
                        break;
                    }
                    dots += 1;
                    part_len = 0;
                    k += 1;
                    continue;
                }
                if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'=' {
                    part_len += 1;
                    k += 1;
                } else {
                    break;
                }
            }
            if valid && dots == 2 && part_len >= 4 && k >= 24 {
                return Some("JWT Token");
            }
        }
        if let Some(hit) = match_kv_secret(bytes, i) {
            return Some(hit);
        }
    }
    None
}

fn redact_secrets_preserve_lines(input: &str) -> String {
    let mut masked_lines: Vec<String> = Vec::new();
    let mut in_pem = false;
    for line in input.split('\n') {
        let upper = line.to_ascii_uppercase();
        if let Some(begin_pos) = upper.find("-----BEGIN ") {
            if let Some(end_hdr) = upper[begin_pos + 11..].find("-----") {
                let hdr = &upper[begin_pos + 11..begin_pos + 11 + end_hdr];
                if hdr.contains("PRIVATE KEY") {
                    if !upper[begin_pos + 11 + end_hdr + 5..].contains("-----END ") {
                        in_pem = true;
                    }
                    masked_lines.push("[REDACTED_PRIVATE_KEY]".to_string());
                    continue;
                }
            }
        }
        if in_pem {
            if upper.contains("-----END ") {
                in_pem = false;
            }
            masked_lines.push("[REDACTED_PRIVATE_KEY]".to_string());
            continue;
        }
        masked_lines.push(line.to_string());
    }
    let joined = masked_lines.join("\n");
    let bytes = joined.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;
    while i < len {
        let rest = &bytes[i..];
        if rest.starts_with(b"sk-") {
            let mut j = 3;
            while j < rest.len() && is_alnum_dash_underscore(rest[j]) {
                j += 1;
            }
            if j >= 11 {
                out.push_str("sk-[REDACTED]");
                i += j;
                continue;
            }
        }
        if rest.len() >= 24
            && matches!(rest[0].to_ascii_lowercase(), b's' | b'r' | b'p')
            && rest[1].eq_ignore_ascii_case(&b'k')
            && (rest[2] == b'_' || rest[2] == b'-')
            && (rest[3..7].eq_ignore_ascii_case(b"live") || rest[3..7].eq_ignore_ascii_case(b"test"))
            && (rest[7] == b'_' || rest[7] == b'-')
        {
            let mut j = 8;
            while j < rest.len() && rest[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if j >= 24 {
                out.push_str("[REDACTED_STRIPE_KEY]");
                i += j;
                continue;
            }
        }
        if rest.len() >= 4
            && (rest[..4] == *b"ghp_"
                || rest[..4] == *b"gho_"
                || rest[..4] == *b"ghu_"
                || rest[..4] == *b"ghs_"
                || rest[..4] == *b"ghr_")
        {
            let mut j = 4;
            while j < rest.len() && rest[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if j >= 14 {
                out.push_str("[REDACTED_TOKEN]");
                i += j;
                continue;
            }
        }
        if rest.starts_with(b"github_pat_") {
            let mut j = 11;
            while j < rest.len() && (rest[j].is_ascii_alphanumeric() || rest[j] == b'_') {
                j += 1;
            }
            if j >= 21 {
                out.push_str("[REDACTED_TOKEN]");
                i += j;
                continue;
            }
        }
        if rest.len() >= 39
            && rest[..4].eq_ignore_ascii_case(b"AIza")
            && rest[4..39].iter().all(|&b| is_alnum_dash_underscore(b))
        {
            let mut j = 39;
            while j < rest.len() && is_alnum_dash_underscore(rest[j]) {
                j += 1;
            }
            out.push_str("[REDACTED_API_KEY]");
            i += j;
            continue;
        }
        if rest.len() >= 20
            && (rest[..4].eq_ignore_ascii_case(b"AKIA") || rest[..4].eq_ignore_ascii_case(b"ASIA"))
            && rest[4..20].iter().all(|&b| b.is_ascii_alphanumeric())
        {
            out.push_str("[REDACTED_AWS_KEY]");
            i += 20;
            continue;
        }
        if rest.len() >= 37
            && rest[..3].eq_ignore_ascii_case(b"hf_")
            && rest[3..37].iter().all(|&b| b.is_ascii_alphanumeric())
        {
            let mut j = 37;
            while j < rest.len() && rest[j].is_ascii_alphanumeric() {
                j += 1;
            }
            out.push_str("[REDACTED_HF_TOKEN]");
            i += j;
            continue;
        }
        if rest.starts_with(b"eyJ") && (i == 0 || !is_alnum_dash_underscore(bytes[i - 1])) {
            let mut p1 = 3;
            while p1 < rest.len() && is_alnum_dash_underscore(rest[p1]) {
                p1 += 1;
            }
            if p1 >= 13 && p1 < rest.len() && rest[p1] == b'.' {
                let s2 = p1 + 1;
                let mut p2 = s2;
                while p2 < rest.len() && is_alnum_dash_underscore(rest[p2]) {
                    p2 += 1;
                }
                if p2 - s2 >= 10 && p2 < rest.len() && rest[p2] == b'.' {
                    let s3 = p2 + 1;
                    let mut p3 = s3;
                    while p3 < rest.len() && (is_alnum_dash_underscore(rest[p3]) || rest[p3] == b'=') {
                        p3 += 1;
                    }
                    if p3 - s3 >= 5 {
                        out.push_str("[REDACTED_JWT]");
                        i += p3;
                        continue;
                    }
                }
            }
        }
        if rest.len() > 7 && rest[..6].eq_ignore_ascii_case(b"bearer") && (rest[6] == b' ' || rest[6] == b'\t') {
            let mut j = 6;
            while j < rest.len() && (rest[j] == b' ' || rest[j] == b'\t') {
                j += 1;
            }
            let mut k = j;
            while k < rest.len() && !rest[k].is_ascii_whitespace() {
                k += 1;
            }
            if k > j {
                out.push_str("Bearer [REDACTED]");
                i += k;
                continue;
            }
        }
        const KV_KEYS: &[&[u8]] = &[
            b"password",
            b"secret_access_key",
            b"secret_key",
            b"api_key",
            b"api-key",
            b"apikey",
            b"passwd",
            b"secret",
            b"cookie",
            b"token",
            b"auth",
        ];
        let prev_word = i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_' || bytes[i - 1] == b'-');
        let mut matched_kw = 0usize;
        if !prev_word && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
            let mut key_end = i;
            while key_end < len && (bytes[key_end].is_ascii_alphanumeric() || bytes[key_end] == b'_' || bytes[key_end] == b'-') && key_end - i < 64 {
                key_end += 1;
            }
            let ident = &bytes[i..key_end];
            for kw in KV_KEYS {
                if ident.eq_ignore_ascii_case(kw)
                    || (ident.len() > kw.len()
                        && (ident[ident.len() - kw.len() - 1] == b'_' || ident[ident.len() - kw.len() - 1] == b'-')
                        && ident[ident.len() - kw.len()..].eq_ignore_ascii_case(kw))
                {
                    matched_kw = ident.len();
                    break;
                }
            }
        }
        if matched_kw > 0 {
            let mut j = matched_kw;
            while j < rest.len() && (rest[j] == b' ' || rest[j] == b'\t') {
                j += 1;
            }
            if j < rest.len() && (rest[j] == b':' || rest[j] == b'=') {
                j += 1;
                while j < rest.len() && (rest[j] == b' ' || rest[j] == b'\t') {
                    j += 1;
                }
                if j < rest.len() && (rest[j] == b'\'' || rest[j] == b'"') {
                    j += 1;
                }
                let val_start = j;
                while j < rest.len() {
                    let ch = joined[i + j..].chars().next().unwrap();
                    if ch.is_whitespace() || matches!(ch, '\'' | '"' | ',' | ';' | '}' | '{' | ']') {
                        break;
                    }
                    j += ch.len_utf8();
                }
                if j > val_start {
                    out.push_str(&joined[i..i + matched_kw]);
                    out.push_str("=[REDACTED]");
                    i += j;
                    continue;
                }
            }
        }
        let ch = joined[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn write_spill_log(prefix: &str, content: &str) -> Option<String> {
    let digest = sha256_hex(content.as_bytes());
    let sha12 = &digest[..12.min(digest.len())];
    let dir = env::temp_dir();
    let primary = dir.join(format!("{}-{}.log", prefix, sha12));
    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    open_opts.custom_flags(O_NOFOLLOW_FLAG).mode(0o600);
    let (target, mut file) = match open_opts.open(&primary) {
        Ok(f) => (primary, f),
        Err(_) => {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let fallback = dir.join(format!("{}-{}-{}-{}.log", prefix, sha12, std::process::id(), nanos));
            let mut fb_opts = OpenOptions::new();
            fb_opts.write(true).create_new(true);
            #[cfg(unix)]
            fb_opts.custom_flags(O_NOFOLLOW_FLAG).mode(0o600);
            let f = fb_opts.open(&fallback).ok()?;
            (fallback, f)
        }
    };
    #[cfg(unix)]
    let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o600));
    file.write_all(content.as_bytes()).ok()?;
    Some(target.to_string_lossy().into_owned())
}

fn clamp_line_chars(line: &str, max_chars: usize) -> String {
    if line.chars().count() <= max_chars {
        return line.to_string();
    }
    let keep = max_chars.saturating_sub(3);
    let mut out: String = line.chars().take(keep).collect();
    out.push_str("...");
    out
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut cut = max_bytes;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text[..cut].to_string()
}

pub fn apply_output_guard(text: &str, max_bytes: usize, label: &str) -> (String, bool, Option<String>) {
    let is_minified = text
        .lines()
        .any(|l| l.chars().count() > MINIFIED_LINE_THRESHOLD);
    if !is_minified && text.len() <= max_bytes {
        return (text.to_string(), false, None);
    }

    let redacted = redact_secrets_preserve_lines(text);
    let prefix = if label == "cmd" || label == "cmd_run" { "9r-cmd" } else { "9r-out" };
    let log_path = write_spill_log(prefix, &redacted);
    let path_display = log_path.as_deref().unwrap_or("<unavailable>");
    let kb = (text.len() as f64) / 1024.0;
    let guidance = format!(
        "\nOutput {:.1} KB saved at {}; use fs_search or file_read(ranges=...) to inspect needed lines.",
        kb, path_display
    );
    let header = if is_minified {
        "[MINIFIED/LONG-LINE GUARD]\n"
    } else {
        ""
    };

    if max_bytes <= header.len() + guidance.len() {
        let mut combined = String::from(header);
        combined.push_str(&guidance);
        return (truncate_utf8_bytes(&combined, max_bytes), true, log_path);
    }

    let body_budget = max_bytes - header.len() - guidance.len();
    let mut body = String::new();
    for line in redacted.lines() {
        let clamped = clamp_line_chars(line, MINIFIED_LINE_THRESHOLD);
        let sep_len = if body.is_empty() { 0 } else { 1 };
        if body.len() + sep_len + clamped.len() > body_budget {
            if body.is_empty() {
                body.push_str(&truncate_utf8_bytes(&clamped, body_budget));
            }
            break;
        }
        if sep_len == 1 {
            body.push('\n');
        }
        body.push_str(&clamped);
    }

    let mut out = String::with_capacity(header.len() + body.len() + guidance.len());
    out.push_str(header);
    out.push_str(&body);
    out.push_str(&guidance);
    (out, true, log_path)
}

enum CmdOutcome {
    NotFound,
    TimedOut,
    Done(i32, String, String),
}

fn read_bounded_stream<R: Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < max_bytes {
                    let take = n.min(max_bytes - out.len());
                    out.extend_from_slice(&buf[..take]);
                }
            }
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    out
}

fn run_cmd_with_timeout(
    mut cmd: Command,
    stdin_data: Option<&[u8]>,
    timeout_ms: u64,
    max_capture: usize,
) -> Result<CmdOutcome, String> {
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(CmdOutcome::NotFound),
        Err(e) => return Err(format!("Failed spawning command: {}", e)),
    };

    let stdout_handle = child
        .stdout
        .take()
        .map(|s| thread::spawn(move || read_bounded_stream(s, max_capture)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|s| thread::spawn(move || read_bounded_stream(s, max_capture)));

    let stdin_handle = if let Some(data) = stdin_data {
        let owned = data.to_vec();
        child.stdin.take().map(|mut sin| {
            thread::spawn(move || {
                let _ = sin.write_all(&owned);
            })
        })
    } else {
        None
    };

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    if let Some(h) = stdin_handle {
        let _ = h.join();
    }
    let out_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let err_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if timed_out {
        return Ok(CmdOutcome::TimedOut);
    }
    let code = status.and_then(|s| s.code()).unwrap_or(1);
    Ok(CmdOutcome::Done(
        code,
        String::from_utf8_lossy(&out_bytes).into_owned(),
        String::from_utf8_lossy(&err_bytes).into_owned(),
    ))
}

fn find_in_path(bin: &str) -> Option<PathBuf> {
    let path_os = env::var_os("PATH")?;
    for dir in env::split_paths(&path_os) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn is_nearest_pkg_esm(path: &Path) -> bool {
    let mut cur = path.parent();
    for _ in 0..16 {
        let Some(dir) = cur else {
            break;
        };
        let pkg = dir.join("package.json");
        if pkg.is_file() {
            if let Ok(raw) = fs::read_to_string(&pkg) {
                if let Ok(parsed) = json::parse(raw.strip_prefix('\u{feff}').unwrap_or(&raw)) {
                    return parsed.get("type").and_then(|v| v.as_str()) == Some("module");
                }
            }
            return false;
        }
        cur = dir.parent();
    }
    false
}

fn validate_yaml_structural(text: &str) -> Result<(), String> {
    let cleaned = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut in_single = false;
    let mut in_double = false;
    let mut stack: Vec<(u8, usize)> = Vec::new();
    let mut block_parent_indent: Option<usize> = None;

    for (idx, raw_line) in cleaned.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.trim_end_matches('\r');
        let indent = line.bytes().take_while(|&b| b == b' ').count();

        if let Some(parent_ind) = block_parent_indent {
            if line.trim().is_empty() {
                continue;
            }
            if indent > parent_ind {
                continue;
            }
            block_parent_indent = None;
        }

        if !in_single && !in_double {
            let leading_ws: String = line.chars().take_while(|c| *c == ' ' || *c == '\t').collect();
            if leading_ws.contains('\t') {
                return Err(format!(
                    "YAML syntax error at line {}: leading tab indentation is forbidden",
                    line_no
                ));
            }
        }

        let chars: Vec<char> = line.chars().collect();
        let mut i = 0usize;
        let mut last_code_char: Option<char> = None;
        let mut prev_code_char: Option<char> = None;
        while i < chars.len() {
            let c = chars[i];
            if in_double {
                if c == '\\' {
                    i += 2;
                    continue;
                }
                if c == '"' {
                    in_double = false;
                }
                i += 1;
                continue;
            }
            if in_single {
                if c == '\'' {
                    if i + 1 < chars.len() && chars[i + 1] == '\'' {
                        i += 2;
                        continue;
                    }
                    in_single = false;
                }
                i += 1;
                continue;
            }
            if c == '#' && (i == 0 || chars[i - 1] == ' ' || chars[i - 1] == '\t') {
                break;
            }
            let can_open_quote = i == 0
                || matches!(chars[i - 1], ' ' | '\t' | ':' | '-' | '[' | ',');
            match c {
                '\'' if can_open_quote => {
                    in_single = true;
                    prev_code_char = last_code_char;
                    last_code_char = Some(c);
                }
                '"' if can_open_quote => {
                    in_double = true;
                    prev_code_char = last_code_char;
                    last_code_char = Some(c);
                }
                '[' => stack.push((b'[', line_no)),
                '{' => stack.push((b'{', line_no)),
                ']' => match stack.pop() {
                    Some((b'[', _)) => {}
                    _ => {
                        return Err(format!(
                            "YAML syntax error at line {}: unexpected ']'",
                            line_no
                        ));
                    }
                },
                '}' => match stack.pop() {
                    Some((b'{', _)) => {}
                    _ => {
                        return Err(format!(
                            "YAML syntax error at line {}: unexpected '}}'",
                            line_no
                        ));
                    }
                },
                _ => {
                    if !c.is_whitespace() {
                        prev_code_char = last_code_char;
                        last_code_char = Some(c);
                    }
                }
            }
            i += 1;
        }

        if !in_single && !in_double && stack.is_empty() {
            let code_part = line.split('#').next().unwrap_or("").trim_end();
            let val_after = if let Some(pos) = code_part.find(':') {
                code_part[pos + 1..].trim()
            } else if let Some(rest) = code_part.trim_start().strip_prefix('-') {
                rest.trim()
            } else {
                ""
            };
            let is_block = !val_after.is_empty()
                && (val_after.starts_with('|') || val_after.starts_with('>'))
                && val_after[1..].bytes().all(|b| b.is_ascii_digit() || b == b'-' || b == b'+');
            if is_block {
                block_parent_indent = Some(indent);
            }
        }
        let _ = prev_code_char;
    }

    if in_single || in_double {
        return Err("YAML syntax error: unclosed quote".to_string());
    }
    if let Some((b, line_no)) = stack.last() {
        return Err(format!(
            "YAML syntax error at line {}: unclosed '{}'",
            line_no, *b as char
        ));
    }
    Ok(())
}

fn check_node_stdin(text: &str, input_type: &str) -> Result<Result<(), String>, ()> {
    let mut cmd = Command::new("node");
    cmd.arg(format!("--input-type={}", input_type)).arg("--check");
    match run_cmd_with_timeout(cmd, Some(text.as_bytes()), SYNTAX_CHECK_TIMEOUT_MS, 65536) {
        Ok(CmdOutcome::NotFound) | Ok(CmdOutcome::TimedOut) => Err(()),
        Ok(CmdOutcome::Done(0, _, _)) => Ok(Ok(())),
        Ok(CmdOutcome::Done(_, _, stderr)) => Ok(Err(stderr)),
        Err(_) => Err(()),
    }
}

fn extract_node_error(stderr: &str) -> String {
    for line in stderr.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("SyntaxError:")
            || trimmed.starts_with("ReferenceError:")
            || trimmed.starts_with("Error:")
        {
            return trimmed.to_string();
        }
    }
    stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("JS syntax error")
        .to_string()
}

fn run_hdl_linter(
    bin: &str,
    args: &[&str],
    target_path: &Path,
    content: Option<&str>,
    ext: &str,
) -> Result<(), String> {
    let mut temp_file: Option<PathBuf> = None;
    let check_path = if let Some(text) = content {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = env::temp_dir().join(format!(
            "9r_hdl_{}_{}.{}",
            std::process::id(),
            nanos,
            ext
        ));
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.custom_flags(O_NOFOLLOW_FLAG).mode(0o600);
        let Ok(mut f) = opts.open(&tmp) else {
            return Ok(());
        };
        if f.write_all(text.as_bytes()).is_err() {
            let _ = fs::remove_file(&tmp);
            return Ok(());
        }
        temp_file = Some(tmp.clone());
        tmp
    } else {
        target_path.to_path_buf()
    };

    let mut cmd = Command::new(bin);
    cmd.args(args);
    if let Some(dir) = target_path.parent() {
        let dir_str = dir.to_string_lossy();
        if bin == "verilator" {
            cmd.arg(format!("-I{}", dir_str));
        } else if bin == "iverilog" {
            cmd.arg("-I").arg(dir).arg("-y").arg(dir);
        }
    }
    cmd.arg(&check_path);
    let res = run_cmd_with_timeout(cmd, None, SYNTAX_CHECK_TIMEOUT_MS, 65536);
    if let Some(tmp) = temp_file {
        let _ = fs::remove_file(tmp);
    }
    match res {
        Ok(CmdOutcome::Done(code, _, stderr)) if code != 0 => {
            let msg = stderr
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("HDL lint error");
            Err(format!("{} error: {}", bin, msg))
        }
        _ => Ok(()),
    }
}

fn looks_like_jsx(content: &str) -> bool {
    let sample: String = content.chars().take(65536).collect();
    if sample.contains("\"use client\"")
        || sample.contains("'use client'")
        || sample.contains("\"use server\"")
        || sample.contains("'use server'")
        || sample.contains("from \"react\"")
        || sample.contains("from 'react'")
    {
        return true;
    }
    sample.contains("</")
        && (sample.contains("return (") || sample.contains("return(") || sample.contains("=> ("))
}

fn is_esm_fallback_error(stderr: &str) -> bool {
    stderr.contains("Cannot use import statement")
        || stderr.contains("Unexpected token 'export'")
        || stderr.contains("import declarations may only appear")
        || stderr.contains("export declarations may only appear")
        || stderr.contains("await is only valid in async functions")
        || stderr.contains("import.meta")
}

pub fn verify_syntax_fast(path: &Path, content: Option<&str>) -> Result<(), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    let Some(ext_s) = ext.as_deref() else {
        return Ok(());
    };

    match ext_s {
        "json" => {
            let owned;
            let raw = match content {
                Some(c) => c,
                None => {
                    owned = fs::read_to_string(path).map_err(|e| e.to_string())?;
                    &owned
                }
            };
            let trimmed = raw.strip_prefix('\u{feff}').unwrap_or(raw);
            if json::parse(trimmed).is_err() {
                return Err(
                    "Invalid JSON syntax (or disallowed NaN/Infinity constant)".to_string(),
                );
            }
            Ok(())
        }
        "py" => {
            let owned;
            let raw = match content {
                Some(c) => c,
                None => {
                    owned = fs::read_to_string(path).map_err(|e| e.to_string())?;
                    &owned
                }
            };
            let mut cmd = Command::new("python3");
            cmd.arg("-I")
                .arg("-c")
                .arg("import ast,sys; ast.parse(sys.stdin.read(), filename=sys.argv[1])")
                .arg(path.to_string_lossy().as_ref());
            match run_cmd_with_timeout(cmd, Some(raw.as_bytes()), SYNTAX_CHECK_TIMEOUT_MS, 65536) {
                Ok(CmdOutcome::Done(code, _, stderr)) if code != 0 => {
                    let last = stderr
                        .trim()
                        .lines()
                        .last()
                        .unwrap_or("Python syntax error");
                    Err(format!("Python syntax error: {}", last))
                }
                _ => Ok(()),
            }
        }
        "js" | "mjs" | "cjs" => {
            if let Some(text) = content {
                match ext_s {
                    "mjs" => match check_node_stdin(text, "module") {
                        Ok(Err(stderr)) => Err(format!("JS syntax error: {}", extract_node_error(&stderr))),
                        _ => Ok(()),
                    },
                    "cjs" => match check_node_stdin(text, "commonjs") {
                        Ok(Err(stderr)) => Err(format!("JS syntax error: {}", extract_node_error(&stderr))),
                        _ => Ok(()),
                    },
                    _ => {
                        if is_nearest_pkg_esm(path) {
                            match check_node_stdin(text, "module") {
                                Ok(Err(stderr)) => {
                                    if stderr.contains("Unexpected token '<'") && looks_like_jsx(text) {
                                        return Ok(());
                                    }
                                    Err(format!("JS syntax error: {}", extract_node_error(&stderr)))
                                }
                                _ => Ok(()),
                            }
                        } else {
                            match check_node_stdin(text, "commonjs") {
                                Ok(Err(stderr)) => {
                                    if is_esm_fallback_error(&stderr) {
                                        match check_node_stdin(text, "module") {
                                            Ok(Err(err2)) => {
                                                if err2.contains("Unexpected token '<'") && looks_like_jsx(text) {
                                                    return Ok(());
                                                }
                                                Err(format!(
                                                    "JS syntax error: {}",
                                                    extract_node_error(&err2)
                                                ))
                                            }
                                            _ => Ok(()),
                                        }
                                    } else {
                                        if stderr.contains("Unexpected token '<'") && looks_like_jsx(text) {
                                            return Ok(());
                                        }
                                        Err(format!(
                                            "JS syntax error: {}",
                                            extract_node_error(&stderr)
                                        ))
                                    }
                                }
                                _ => Ok(()),
                            }
                        }
                    }
                }
            } else {
                let mut cmd = Command::new("node");
                cmd.arg("--check").arg("--").arg(path);
                match run_cmd_with_timeout(cmd, None, SYNTAX_CHECK_TIMEOUT_MS, 65536) {
                    Ok(CmdOutcome::Done(code, _, stderr)) if code != 0 => {
                        if stderr.contains("Unexpected token '<'") {
                            if let Ok(raw) = fs::read_to_string(path) {
                                if looks_like_jsx(&raw) {
                                    return Ok(());
                                }
                            }
                        }
                        Err(format!("JS syntax error: {}", extract_node_error(&stderr)))
                    }
                    _ => Ok(()),
                }
            }
        }
        "toml" => {
            let owned;
            let raw = match content {
                Some(c) => c,
                None => {
                    owned = fs::read_to_string(path).map_err(|e| e.to_string())?;
                    &owned
                }
            };
            let mut cmd = Command::new("python3");
            cmd.arg("-I")
                .arg("-c")
                .arg("import sys,tomllib; tomllib.loads(sys.stdin.read())");
            match run_cmd_with_timeout(cmd, Some(raw.as_bytes()), SYNTAX_CHECK_TIMEOUT_MS, 65536) {
                Ok(CmdOutcome::Done(code, _, stderr)) if code != 0 => {
                    if stderr.contains("No module named 'tomllib'") {
                        return Ok(());
                    }
                    let last = stderr.trim().lines().last().unwrap_or("TOML syntax error");
                    Err(format!("TOML syntax error: {}", last))
                }
                _ => Ok(()),
            }
        }
        "yaml" | "yml" => {
            let owned;
            let raw = match content {
                Some(c) => c,
                None => {
                    owned = fs::read_to_string(path).map_err(|e| e.to_string())?;
                    &owned
                }
            };
            validate_yaml_structural(raw)
        }
        "v" | "sv" => {
            if find_in_path("verilator").is_some() {
                run_hdl_linter("verilator", &["--lint-only"], path, content, ext_s)
            } else if find_in_path("iverilog").is_some() {
                run_hdl_linter("iverilog", &["-t", "null"], path, content, ext_s)
            } else {
                Ok(())
            }
        }
        _ => Ok(()),
    }
}

fn validate_file_security_only(content: &str) -> Result<(), String> {
    if has_lone_utf16_surrogate(content.as_bytes()) {
        return Err("Content contains invalid lone UTF-16 surrogate characters".to_string());
    }
    if let Some(label) = scan_secrets_in_text(content) {
        return Err(format!(
            "[BLOCK] Potential {} detected. Do not write secrets to files.",
            label
        ));
    }
    Ok(())
}

pub fn validate_file_content(path: &Path, content: &str) -> Result<(), String> {
    validate_file_content_opts(path, content, true)
}

pub fn validate_file_content_opts(
    path: &Path,
    content: &str,
    validate_syntax: bool,
) -> Result<(), String> {
    validate_file_security_only(content)?;
    if validate_syntax {
        verify_syntax_fast(path, Some(content))?;
    }
    Ok(())
}

fn parse_gutter_line(line: &str) -> Option<(usize, &str)> {
    let trimmed = line.trim_start_matches([' ', '\t']);
    let digit_end = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digit_end == 0 {
        return None;
    }
    let rest = &trimmed[digit_end..];
    let after = rest.strip_prefix('|').or_else(|| rest.strip_prefix('\t'))?;
    let num = trimmed[..digit_end].parse::<usize>().ok()?;
    Some((num, after))
}

fn has_consecutive_gutter_lines(text: &str) -> bool {
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() < 2 {
        return false;
    }
    let mut nums = Vec::new();
    for line in &lines {
        if line.is_empty() {
            continue;
        }
        match parse_gutter_line(line) {
            Some((n, _)) => nums.push(n),
            None => return false,
        }
    }
    if nums.len() < 2 {
        return false;
    }
    nums.windows(2).all(|w| w[1] == w[0] + 1)
}

fn check_no_pasted_gutter(text: &str, field_name: &str) -> Result<(), String> {
    if has_consecutive_gutter_lines(text) {
        return Err(format!(
            "Refusing {} containing consecutive 'N|' line-number gutters",
            field_name
        ));
    }
    Ok(())
}

fn strip_gutter_for_old(old_str: &str, target_content: &str) -> Option<String> {
    let lines: Vec<&str> = old_str.split_inclusive('\n').collect();
    if lines.is_empty() {
        return None;
    }
    let mut parsed_nums = Vec::new();
    let mut stripped = String::with_capacity(old_str.len());
    let mut matched = 0usize;
    let mut total_non_empty = 0usize;
    for line in &lines {
        let (body, eol) = if let Some(b) = line.strip_suffix('\n') {
            (b, "\n")
        } else {
            (*line, "")
        };
        if !body.is_empty() {
            total_non_empty += 1;
        }
        if let Some((num, rest)) = parse_gutter_line(body) {
            matched += 1;
            parsed_nums.push(num);
            stripped.push_str(rest);
            stripped.push_str(eol);
        } else {
            stripped.push_str(line);
        }
    }
    if matched == 0 || matched * 2 < total_non_empty {
        return None;
    }
    if matched == 1 {
        if total_non_empty != 1
            || stripped.trim().is_empty()
            || target_content.contains(&format!("{}|", parsed_nums[0]))
        {
            return None;
        }
    } else {
        let consecutive = parsed_nums.windows(2).all(|w| w[1] == w[0] + 1);
        if !consecutive && target_content.contains(&format!("{}|", parsed_nums[0])) {
            return None;
        }
    }
    if stripped == old_str {
        None
    } else {
        Some(stripped)
    }
}

fn normalize_ws(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_ws = false;
    for ch in line.trim().chars() {
        if ch == ' ' || ch == '\t' {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            in_ws = false;
            out.push(ch);
        }
    }
    out
}

fn unescape_basic(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' && i + 1 < chars.len() {
            match chars[i + 1] {
                'n' => {
                    out.push('\n');
                    i += 2;
                    continue;
                }
                't' => {
                    out.push('\t');
                    i += 2;
                    continue;
                }
                'r' => {
                    out.push('\r');
                    i += 2;
                    continue;
                }
                '"' => {
                    out.push('"');
                    i += 2;
                    continue;
                }
                '\'' => {
                    out.push('\'');
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn normalize_unicode_line(line: &str) -> String {
    line.chars()
        .map(|c| match c {
            '\u{2018}' | '\u{2019}' => '\'',
            '\u{201C}' | '\u{201D}' => '"',
            '\u{2013}' | '\u{2014}' => '-',
            '\u{00A0}' | '\u{2002}' | '\u{2003}' | '\u{2009}' => ' ',
            other => other,
        })
        .collect()
}

fn exact_spans(content: &str, needle: &str) -> Vec<(usize, usize)> {
    if needle.is_empty() {
        return Vec::new();
    }
    let mut spans = Vec::new();
    let mut start = 0;
    while let Some(pos) = content[start..].find(needle) {
        let abs = start + pos;
        spans.push((abs, abs + needle.len()));
        start = abs + needle.len();
    }
    spans
}

fn split_lines_with_offsets(content: &str) -> (Vec<&str>, Vec<usize>) {
    let mut lines = Vec::new();
    let mut offsets = Vec::new();
    let mut pos = 0;
    for chunk in content.split_inclusive('\n') {
        offsets.push(pos);
        lines.push(chunk);
        pos += chunk.len();
    }
    offsets.push(pos);
    (lines, offsets)
}

fn find_line_spans<F>(content: &str, needle: &str, transform: F) -> Vec<(usize, usize)>
where
    F: Fn(&str) -> String,
{
    let needle_lines: Vec<&str> = needle.split('\n').collect();
    if needle_lines.is_empty() || (needle_lines.len() == 1 && needle_lines[0].is_empty()) {
        return Vec::new();
    }
    let trimmed_needle: Vec<&str> = if needle.ends_with('\n') && needle_lines.last() == Some(&"") {
        needle_lines[..needle_lines.len() - 1].to_vec()
    } else {
        needle_lines
    };
    let (content_lines, offsets) = split_lines_with_offsets(content);
    let window = trimmed_needle.len();
    if window == 0 || window > content_lines.len() {
        return Vec::new();
    }
    let target_norm: Vec<String> = trimmed_needle
        .iter()
        .map(|l| transform(l.trim_end_matches('\r')))
        .collect();

    let mut spans = Vec::new();
    for idx in 0..=(content_lines.len() - window) {
        let mut all_match = true;
        for w in 0..window {
            let line = content_lines[idx + w]
                .trim_end_matches('\n')
                .trim_end_matches('\r');
            if transform(line) != target_norm[w] {
                all_match = false;
                break;
            }
        }
        if all_match {
            let start = offsets[idx];
            let mut end = offsets[idx + window];
            if !needle.ends_with('\n') && end > start && content.as_bytes()[end - 1] == b'\n' {
                end -= 1;
                if end > start && content.as_bytes()[end - 1] == b'\r' {
                    end -= 1;
                }
            }
            spans.push((start, end));
        }
    }
    spans
}

fn leading_indent(line: &str) -> &str {
    let idx = line
        .bytes()
        .take_while(|&b| b == b' ' || b == b'\t')
        .count();
    &line[..idx]
}

fn strip_ascii_indent(s: &str, max_bytes: usize) -> &str {
    let drop_n = s
        .bytes()
        .take(max_bytes)
        .take_while(|&b| b == b' ' || b == b'\t')
        .count();
    &s[drop_n..]
}

fn find_indentation_flexible_spans(content: &str, needle: &str) -> Vec<(usize, usize)> {
    let raw_needle: Vec<&str> = needle.split('\n').collect();
    let needle_lines: Vec<&str> = if needle.ends_with('\n') && raw_needle.last() == Some(&"") {
        raw_needle[..raw_needle.len() - 1].to_vec()
    } else {
        raw_needle
    };
    let (content_lines, offsets) = split_lines_with_offsets(content);
    let window = needle_lines.len();
    if window == 0 || window > content_lines.len() {
        return Vec::new();
    }
    let min_indent = needle_lines
        .iter()
        .filter(|l| !l.trim().is_empty())
        .map(|l| leading_indent(l).len())
        .min()
        .unwrap_or(0);
    let stripped_needle: Vec<&str> = needle_lines
        .iter()
        .map(|l| strip_ascii_indent(l.trim_end_matches('\r'), min_indent))
        .collect();

    let mut spans = Vec::new();
    for idx in 0..=(content_lines.len() - window) {
        let chunk_raw: Vec<&str> = content_lines[idx..idx + window]
            .iter()
            .map(|l| l.trim_end_matches('\n').trim_end_matches('\r'))
            .collect();
        let chunk_indent = chunk_raw
            .iter()
            .filter(|l| !l.trim().is_empty())
            .map(|l| leading_indent(l).len())
            .min()
            .unwrap_or(0);
        let mut all_match = true;
        for w in 0..window {
            let stripped = strip_ascii_indent(chunk_raw[w], chunk_indent);
            if stripped != stripped_needle[w] {
                all_match = false;
                break;
            }
        }
        if all_match {
            let start = offsets[idx];
            let mut end = offsets[idx + window];
            if !needle.ends_with('\n') && end > start && content.as_bytes()[end - 1] == b'\n' {
                end -= 1;
                if end > start && content.as_bytes()[end - 1] == b'\r' {
                    end -= 1;
                }
            }
            spans.push((start, end));
        }
    }
    spans
}

fn run_precise_strategies(content: &str, needle: &str) -> (&'static str, Vec<(usize, usize)>) {
    let exact = exact_spans(content, needle);
    if !exact.is_empty() {
        return ("exact", exact);
    }
    let line_trimmed = find_line_spans(content, needle, |l| l.trim().to_string());
    if !line_trimmed.is_empty() {
        return ("line_trimmed", line_trimmed);
    }
    let ws_norm = find_line_spans(content, needle, normalize_ws);
    if !ws_norm.is_empty() {
        return ("whitespace_normalized", ws_norm);
    }
    let indent_flex = find_indentation_flexible_spans(content, needle);
    if !indent_flex.is_empty() {
        return ("indentation_flexible", indent_flex);
    }
    let unescaped = unescape_basic(needle);
    if unescaped != needle {
        let esc = exact_spans(content, &unescaped);
        if !esc.is_empty() {
            return ("escape_normalized", esc);
        }
    }
    let trimmed = needle.trim();
    if trimmed != needle && !trimmed.is_empty() {
        let tb = exact_spans(content, trimmed);
        if !tb.is_empty() {
            return ("trimmed_boundary", tb);
        }
    }
    let uni = find_line_spans(content, needle, normalize_unicode_line);
    if !uni.is_empty() {
        return ("unicode_normalized", uni);
    }
    ("", Vec::new())
}

fn reindent_replacement(matched_region: &str, old_str: &str, new_str: &str) -> String {
    let target_indent = matched_region
        .split('\n')
        .find(|l| !l.trim().is_empty())
        .map(leading_indent)
        .unwrap_or("");
    let source_indent = old_str
        .split('\n')
        .find(|l| !l.trim().is_empty())
        .map(leading_indent)
        .unwrap_or("");
    if target_indent == source_indent {
        return new_str.to_string();
    }
    let new_lines: Vec<&str> = new_str.split('\n').collect();
    let mut out = Vec::with_capacity(new_lines.len());
    for (idx, line) in new_lines.iter().enumerate() {
        if idx == new_lines.len() - 1 && line.is_empty() && new_str.ends_with('\n') {
            out.push(String::new());
            continue;
        }
        if line.trim().is_empty() {
            out.push(String::new());
        } else if !source_indent.is_empty() && line.starts_with(source_indent) {
            out.push(format!("{}{}", target_indent, &line[source_indent.len()..]));
        } else {
            out.push(format!(
                "{}{}",
                target_indent,
                line.trim_start_matches([' ', '\t'])
            ));
        }
    }
    out.join("\n")
}

fn detect_escape_drift(old_region: &str, new_str: &str) -> Option<&'static str> {
    if !old_region.contains("\\n")
        && new_str.contains("\\n")
        && !new_str.contains('\n')
        && old_region.contains('\n')
    {
        return Some("Detected literal \\n escape drift in replacement");
    }
    if !old_region.contains("\\\\")
        && new_str.matches("\\\\").count() >= 2
        && old_region.matches('\\').count() > 0
        && new_str.matches("\\\\").count() >= old_region.matches('\\').count()
    {
        return Some("Detected backslash doubling drift in replacement");
    }
    None
}

fn similarity_ratio(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let a_chars: Vec<char> = a.chars().take(240).collect();
    let b_chars: Vec<char> = b.chars().take(240).collect();
    let m = a_chars.len();
    let n = b_chars.len();
    let mut prev = vec![0usize; n + 1];
    let mut curr = vec![0usize; n + 1];
    for i in 1..=m {
        for j in 1..=n {
            if a_chars[i - 1] == b_chars[j - 1] {
                curr[j] = prev[j - 1] + 1;
            } else {
                curr[j] = prev[j].max(curr[j - 1]);
            }
        }
        std::mem::swap(&mut prev, &mut curr);
        curr.fill(0);
    }
    (2.0 * (prev[n] as f64)) / ((m + n) as f64)
}

fn format_no_match_hint(content: &str, needle: &str) -> String {
    let first_needle = needle
        .split('\n')
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("");
    if first_needle.is_empty() {
        return "old_string not found with any strategy".to_string();
    }
    let mut scored: Vec<(f64, usize, String)> = Vec::new();
    for (idx, line) in content.split('\n').enumerate() {
        let ratio = similarity_ratio(first_needle, line.trim());
        if ratio >= 0.35 {
            let preview: String = line.chars().take(120).collect();
            scored.push((ratio, idx + 1, preview));
        }
    }
    if scored.is_empty() {
        return "old_string not found with any strategy".to_string();
    }
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.cmp(&b.1))
    });
    let hints: Vec<String> = scored
        .into_iter()
        .take(3)
        .map(|(r, ln, txt)| format!("L{} ({:.2}): {}", ln, r, txt))
        .collect();
    format!("old_string not found; closest lines -> {}", hints.join(" | "))
}

fn build_simple_diff(filename: &str, before: &str, after: &str) -> String {
    if before == after {
        return String::new();
    }
    let a: Vec<&str> = before.split('\n').collect();
    let b: Vec<&str> = after.split('\n').collect();
    let mut prefix = 0usize;
    while prefix < a.len() && prefix < b.len() && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut a_end = a.len();
    let mut b_end = b.len();
    while a_end > prefix && b_end > prefix && a[a_end - 1] == b[b_end - 1] {
        a_end -= 1;
        b_end -= 1;
    }
    let ctx_start = prefix.saturating_sub(3);
    let ctx_a_end = (a_end + 3).min(a.len());
    let ctx_b_end = (b_end + 3).min(b.len());
    let old_count = ctx_a_end - ctx_start;
    let new_count = ctx_b_end - ctx_start;
    let mut out = format!(
        "--- a/{}\n+++ b/{}\n@@ -{},{} +{},{} @@\n",
        filename,
        filename,
        ctx_start + 1,
        old_count,
        ctx_start + 1,
        new_count
    );
    for line in &a[ctx_start..prefix] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
    for line in &a[prefix..a_end] {
        out.push('-');
        out.push_str(line);
        out.push('\n');
    }
    for line in &b[prefix..b_end] {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    for line in &a[a_end..ctx_a_end] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn apply_fuzzy_replace(
    content: &str,
    old_str: &str,
    new_str: &str,
    replace_all: bool,
    filename: &str,
) -> Result<(String, &'static str, String), (String, bool)> {
    if old_str.is_empty() {
        return Err(("old must not be empty".to_string(), false));
    }
    if old_str == new_str {
        return Err(("old and new are identical".to_string(), false));
    }
    if let Err(e) = check_no_pasted_gutter(new_str, "new") {
        return Err((e, false));
    }

    let old_norm = old_str.replace("\r\n", "\n");
    let new_norm = new_str.replace("\r\n", "\n");
    let (mut strategy, mut spans) = run_precise_strategies(content, &old_norm);
    let mut used_old = old_norm.clone();

    if spans.is_empty() {
        if let Some(unguttered) = strip_gutter_for_old(&old_norm, content) {
            let (s2, sp2) = run_precise_strategies(content, &unguttered);
            if !sp2.is_empty() {
                strategy = match s2 {
                    "exact" => "gutter+exact",
                    "line_trimmed" => "gutter+line_trimmed",
                    "whitespace_normalized" => "gutter+whitespace_normalized",
                    "indentation_flexible" => "gutter+indentation_flexible",
                    "escape_normalized" => "gutter+escape_normalized",
                    "trimmed_boundary" => "gutter+trimmed_boundary",
                    "unicode_normalized" => "gutter+unicode_normalized",
                    _ => "gutter",
                };
                spans = sp2;
                used_old = unguttered;
            }
        }
    }

    if spans.is_empty() {
        if content.contains(&new_norm) {
            return Err((
                "old not found, but new is already present".to_string(),
                true,
            ));
        }
        return Err((format_no_match_hint(content, &old_norm), false));
    }

    if spans.len() > 1 && !replace_all {
        return Err((
            format!(
                "Ambiguous match: found {} occurrences via {}; pass replaceAll=true or add context",
                spans.len(),
                strategy
            ),
            false,
        ));
    }

    let first_region = &content[spans[0].0..spans[0].1];
    if let Some(drift) = detect_escape_drift(first_region, &new_norm) {
        return Err((drift.to_string(), false));
    }

    let mut updated = String::with_capacity(content.len() + new_norm.len());
    let mut last_end = 0usize;
    for &(start, end) in &spans {
        updated.push_str(&content[last_end..start]);
        let matched_region = &content[start..end];
        if strategy != "exact" && !strategy.ends_with("+exact") {
            updated.push_str(&reindent_replacement(matched_region, &used_old, &new_norm));
        } else {
            updated.push_str(&new_norm);
        }
        last_end = end;
    }
    updated.push_str(&content[last_end..]);
    let diff = build_simple_diff(filename, content, &updated);
    Ok((updated, strategy, diff))
}

fn apply_insert_text(
    content: &str,
    text: &str,
    before: Option<&str>,
    after: Option<&str>,
    line: Option<i64>,
    filename: &str,
) -> Result<(String, String, String), String> {
    check_no_pasted_gutter(text, "text")?;
    let modes = [before.is_some(), after.is_some(), line.is_some()]
        .iter()
        .filter(|&&b| b)
        .count();
    if modes != 1 {
        return Err("Specify exactly one of before, after, or line".to_string());
    }

    let text_norm = text.replace("\r\n", "\n");
    let (updated, strategy) = if let Some(line_num) = line {
        let lines: Vec<&str> = content.split_inclusive('\n').collect();
        let idx = if line_num <= 1 {
            0
        } else {
            ((line_num - 1) as usize).min(lines.len())
        };
        let chunk = if text_norm.ends_with('\n') || lines.is_empty() {
            text_norm
        } else {
            format!("{}\n", text_norm)
        };
        let mut buf = String::with_capacity(content.len() + chunk.len());
        for l in &lines[..idx] {
            buf.push_str(l);
        }
        buf.push_str(&chunk);
        for l in &lines[idx..] {
            buf.push_str(l);
        }
        (buf, format!("line:{}", line_num))
    } else {
        let anchor_raw = before.or(after).unwrap_or("");
        let anchor = anchor_raw.replace("\r\n", "\n");
        let (strat, spans) = run_precise_strategies(content, &anchor);
        if spans.is_empty() {
            return Err(format_no_match_hint(content, &anchor));
        }
        if spans.len() > 1 {
            return Err(format!("Ambiguous anchor: {} matches", spans.len()));
        }
        let (start, end) = spans[0];
        if before.is_some() {
            let chunk = if text_norm.ends_with('\n') {
                text_norm
            } else {
                format!("{}\n", text_norm)
            };
            let buf = format!("{}{}{}", &content[..start], chunk, &content[start..]);
            (buf, format!("before+{}", strat))
        } else {
            let chunk = if text_norm.starts_with('\n') {
                text_norm
            } else {
                format!("\n{}", text_norm)
            };
            let buf = format!("{}{}{}", &content[..end], chunk, &content[end..]);
            (buf, format!("after+{}", strat))
        }
    };

    let diff = build_simple_diff(filename, content, &updated);
    Ok((updated, strategy, diff))
}

fn encode_with_style(content: &str, has_bom: bool, has_crlf: bool) -> Vec<u8> {
    let normalized = if has_crlf {
        content.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        content.to_string()
    };
    let mut payload = Vec::with_capacity(normalized.len() + 3);
    if has_bom {
        payload.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    payload.extend_from_slice(normalized.as_bytes());
    payload
}

fn write_atomic_raw(target: &Path, payload: &[u8], mode: u32) -> Result<String, String> {
    check_no_symlink_target(target)?;
    let parent = target
        .parent()
        .ok_or_else(|| format!("Invalid parent directory for {}", target.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let now_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".{}.{}.{}.tmp", name, std::process::id(), now_nanos));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.custom_flags(O_NOFOLLOW_FLAG).mode(mode);

    let mut file = opts
        .open(&tmp)
        .map_err(|e| format!("Failed creating temp file {}: {}", tmp.display(), e))?;
    if let Err(e) = file.write_all(payload).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed writing temp file {}: {}", tmp.display(), e));
    }
    drop(file);
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(mode));
    }
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed renaming temp file to {}: {}", target.display(), e));
    }
    let expected = sha256_hex(payload);
    let (actual_bytes, _) = read_regular_bytes(target)?;
    let actual = sha256_hex(&actual_bytes);
    if actual != expected {
        return Err(format!("Post-write sha256 mismatch on {}", target.display()));
    }
    Ok(actual)
}

fn load_existing_for_mutation(
    target: &Path,
    expect_sha256: Option<&str>,
    must_exist: bool,
) -> Result<Option<(Vec<u8>, DecodedFile, String, u32)>, String> {
    match fs::symlink_metadata(target) {
        Ok(_) => {
            let (raw, mode) = read_regular_bytes(target)?;
            let current_sha = sha256_hex(&raw);
            if let Some(exp) = expect_sha256 {
                if exp.len() != 64 || !exp.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(format!(
                        "Invalid expectSha256 on {}: expected 64-char hex, got {}",
                        target.display(),
                        exp.chars().take(12).collect::<String>()
                    ));
                }
                if !current_sha.eq_ignore_ascii_case(exp) {
                    return Err(format!(
                        "Stale write blocked on {}: expected sha256 {}, got {}",
                        target.display(),
                        exp.chars().take(12).collect::<String>(),
                        current_sha.chars().take(12).collect::<String>()
                    ));
                }
            }
            let decoded = decode_text_bytes(&raw, target)?;
            Ok(Some((raw, decoded, current_sha, mode)))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            if must_exist {
                return Err(format!("File not found: {}", target.display()));
            }
            if expect_sha256.is_some() {
                return Err(format!(
                    "Expected sha256 on missing file: {}",
                    target.display()
                ));
            }
            Ok(None)
        }
        Err(e) => Err(format!("Failed checking {}: {}", target.display(), e)),
    }
}

fn agent_board_preflight(
    session_id: &str,
    paths: &[String],
    created_paths: &[String],
    op: &str,
    cwd: &Path,
    port: &str,
    challenge_id: Option<&str>,
    approval_token: Option<&str>,
    backup_existing: bool,
) -> Result<Option<String>, String> {
    let mut all_paths: Vec<String> = Vec::with_capacity(paths.len() + created_paths.len());
    for p in paths {
        if !all_paths.contains(p) {
            all_paths.push(p.clone());
        }
    }
    for p in created_paths {
        if !all_paths.contains(p) {
            all_paths.push(p.clone());
        }
    }

    let deadline = Instant::now() + std::time::Duration::from_millis(BOARD_TIMEOUT_MS);
    let mut check_entries = vec![
        ("action", s("conflict.check")),
        ("sessionId", s(session_id)),
        (
            "paths",
            JsonValue::Array(all_paths.iter().take(50).map(|p| s(p)).collect()),
        ),
        ("op", s(op)),
        ("cwd", s(&cwd.to_string_lossy())),
        ("projectRoot", s(&cwd.to_string_lossy())),
    ];
    if let (Some(cid), Some(tok)) = (challenge_id, approval_token) {
        if !cid.is_empty() && !tok.is_empty() {
            check_entries.push(("challengeId", s(cid)));
            check_entries.push(("approvalToken", s(tok)));
        }
    }
    let check_req = JsonValue::obj(check_entries);
    if let Some(res) = post_api(&check_req, port, deadline) {
        if let Some(obj) = res.as_object() {
            let _ = obj;
            let taint_blocked = res
                .get("taintBlocked")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if taint_blocked {
                let reason = res
                    .get("taintBlockReason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tainted session");
                return Err(format!("[BLOCK] Agent Board taint guard blocked: {}", reason));
            }
            let policy = res
                .get("policy")
                .or_else(|| res.get("conflict_policy"))
                .and_then(|v| v.as_str())
                .unwrap_or("warn");
            let overridden = res
                .get("overridden")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let conflicts = res
                .get("conflicts")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            if conflicts && policy.eq_ignore_ascii_case("block") && !overridden {
                return Err("[BLOCK] Agent Board conflict policy blocked file mutation".to_string());
            }
        } else if let Some(arr) = res.as_array() {
            let has_block = arr.iter().any(|item| {
                item.get("policy")
                    .and_then(|v| v.as_str())
                    .is_some_and(|p| p.eq_ignore_ascii_case("block"))
            });
            if has_block {
                return Err("[BLOCK] Agent Board conflict policy blocked file mutation".to_string());
            }
        }
    } else {
        let fail_closed = env::var("NINEROUTER_FAILSAFE")
            .map(|v| v.trim() == "fail-closed-on-delete-only")
            .unwrap_or(false);
        if fail_closed && matches!(op, "delete" | "move" | "bash_rm") {
            return Err(
                "[BLOCK] Agent Board failsafe: server unreachable during delete operation"
                    .to_string(),
            );
        }
    }

    let mut checkpoint_id: Option<String> = None;
    if (backup_existing && !paths.is_empty()) || !created_paths.is_empty() {
        let mut backup_entries = vec![
            ("action", s("shadow.backup")),
            ("sessionId", s(session_id)),
            (
                "paths",
                JsonValue::Array(paths.iter().take(50).map(|p| s(p)).collect()),
            ),
            ("cwd", s(&cwd.to_string_lossy())),
            ("projectRoot", s(&cwd.to_string_lossy())),
        ];
        if !created_paths.is_empty() {
            backup_entries.push((
                "createdPaths",
                JsonValue::Array(created_paths.iter().take(50).map(|p| s(p)).collect()),
            ));
        }
        let backup_req = JsonValue::obj(backup_entries);
        if let Some(res) = post_api(
            &backup_req,
            port,
            Instant::now() + std::time::Duration::from_millis(BOARD_TIMEOUT_MS),
        ) {
            checkpoint_id = res
                .get("id")
                .or_else(|| res.get("checkpointId"))
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .map(|v| v.to_string());
        }
    }

    if !all_paths.is_empty() {
        let claim_req = JsonValue::obj(vec![
            ("action", s("claim.add")),
            ("sessionId", s(session_id)),
            (
                "paths",
                JsonValue::Array(all_paths.iter().take(50).map(|p| s(p)).collect()),
            ),
            ("kind", s("editing")),
            ("cwd", s(&cwd.to_string_lossy())),
            ("projectRoot", s(&cwd.to_string_lossy())),
        ]);
        let _ = post_api(&claim_req, port, Instant::now() + std::time::Duration::from_millis(250));
    }
    Ok(checkpoint_id)
}

fn seal_backup_hashes(
    checkpoint_id: &str,
    hashes: &[(String, String)],
    cwd: &Path,
    port: &str,
) {
    if checkpoint_id.is_empty() || hashes.is_empty() {
        return;
    }
    let hash_obj = JsonValue::Object(
        hashes
            .iter()
            .take(200)
            .map(|(p, sha)| (p.clone(), s(sha)))
            .collect(),
    );
    let req = JsonValue::obj(vec![
        ("action", s("shadow.seal")),
        ("id", s(checkpoint_id)),
        ("hashes", hash_obj),
        ("cwd", s(&cwd.to_string_lossy())),
        ("projectRoot", s(&cwd.to_string_lossy())),
    ]);
    let _ = request_api_pooled("POST", "/api/native-agents", Some(&req), port, 300);
}

fn enforce_red_first_and_zero_progress(
    session_id: &str,
    targets: &[PathBuf],
    added_texts: &[(&Path, &str)],
    cwd: &Path,
    port: &str,
) -> Result<(), String> {
    let target_strs: Vec<String> = targets
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    if !session_id.is_empty()
        && !is_override_active()
        && env::var("DISABLE_LOOP_GUARD").ok().as_deref() != Some("1")
    {
        let st = read_parsed_loop_state(session_id);
        if st.zero_progress.auto_stopped || st.zero_progress.turns >= 3 {
            let cps = &st.zero_progress.rollback_checkpoints;
            let mut rb_note = if cps.is_empty() {
                "call fs_undo(checkpointId='last')".to_string()
            } else {
                format!("call fs_undo on checkpoints [{}]", cps.join(", "))
            };
            if env::var("NINEROUTER_AUTO_ROLLBACK").ok().as_deref() == Some("1") {
                let restore_ids: Vec<String> = if cps.is_empty() {
                    vec!["last".to_string()]
                } else {
                    cps.iter().rev().cloned().collect()
                };
                let mut restored_ids = Vec::new();
                for cp in &restore_ids {
                    let req = JsonValue::obj(vec![
                        ("action", s("shadow.restore")),
                        ("id", s(cp)),
                        ("sessionId", s(session_id)),
                        ("dryRun", JsonValue::Bool(false)),
                        ("force", JsonValue::Bool(false)),
                        ("cwd", s(&cwd.to_string_lossy())),
                        ("projectRoot", s(&cwd.to_string_lossy())),
                    ]);
                    if let Ok((status, _)) =
                        request_api_pooled("POST", "/api/native-agents", Some(&req), port, 500)
                    {
                        if (200..300).contains(&status) {
                            restored_ids.push(cp.clone());
                        }
                    }
                }
                if !restored_ids.is_empty() {
                    remove_zero_progress_rollback_checkpoints(session_id, &restored_ids);
                }
                rb_note = format!(
                    "auto-rollback restored {}/{} checkpoint(s)",
                    restored_ids.len(),
                    restore_ids.len()
                );
            }
            return Err(format!(
                "Zero-progress 3-turn limit reached (turns={}): edit blocked ({}).",
                st.zero_progress.turns, rb_note
            ));
        }
        if let Some(hit) = find_locked_test_hit(session_id, &target_strs, cwd) {
            return Err(format!(
                "Locked Red-First: test file '{}' is read-only until failing tests pass.",
                hit
            ));
        }
    }
    if red_first_enabled() {
        for (p, added) in added_texts {
            if is_test_file_path(p) {
                if let Some(tok) = detect_test_weakening(added) {
                    return Err(format!(
                        "Locked Red-First: test-weakening edit ('{}') blocked on '{}'.",
                        tok,
                        p.display()
                    ));
                }
            }
        }
    }
    Ok(())
}

fn agent_board_post_record(
    session_id: &str,
    tool: &str,
    op: &str,
    path: &Path,
    sha_after: &str,
    cwd: &Path,
    port: &str,
) {
    let path_str = path.to_string_lossy().into_owned();
    let entry = JsonValue::obj(vec![
        ("ts", s(&utc_now_iso())),
        ("source", s("mcp")),
        ("tool", s(tool)),
        ("detail", s(&redact_text(&path_str, DETAIL_LIMIT))),
        ("status", s("ok")),
    ]);
    let _ = write_activity_entry(&entry);
    if !session_id.is_empty() {
        let req = JsonValue::obj(vec![
            ("action", s("event.record")),
            ("sessionId", s(session_id)),
            ("path", s(&path_str)),
            ("op", s(op)),
            ("tool", s(tool)),
            ("shaAfter", s(sha_after)),
            ("cwd", s(&cwd.to_string_lossy())),
            ("projectRoot", s(&cwd.to_string_lossy())),
        ]);
        let _ = request_api_pooled("POST", "/api/native-agents", Some(&req), port, 300);
    }
}

fn log_blocked_activity(tool: &str, detail: &str) {
    let entry = JsonValue::obj(vec![
        ("ts", s(&utc_now_iso())),
        ("source", s("mcp")),
        ("tool", s(tool)),
        ("detail", s(&redact_text(detail, DETAIL_LIMIT))),
        ("status", s("block")),
    ]);
    let _ = write_activity_entry(&entry);
}

fn resolve_session_id(args: &JsonValue) -> String {
    args.get("sessionId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            env::var("NINEROUTER_SESSION_ID")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default()
}

fn parse_single_range(spec: &str) -> Result<(usize, usize), String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("Empty line range".to_string());
    }
    if let Some((a, b)) = trimmed.split_once('-') {
        let start = a
            .trim()
            .parse::<usize>()
            .map_err(|_| format!("Invalid range start '{}'", trimmed))?;
        let end = b
            .trim()
            .parse::<usize>()
            .map_err(|_| format!("Invalid range end '{}'", trimmed))?;
        if start < 1 || end < start {
            return Err(format!("Invalid line range '{}'", trimmed));
        }
        Ok((start, end))
    } else {
        let line = trimmed
            .parse::<usize>()
            .map_err(|_| format!("Invalid line range '{}'", trimmed))?;
        if line < 1 {
            return Err(format!("Invalid line range '{}'", trimmed));
        }
        Ok((line, line))
    }
}

fn parse_ranges_arg(val: &JsonValue) -> Result<Vec<(usize, usize)>, String> {
    let mut specs = Vec::new();
    match val {
        JsonValue::String(raw) => {
            for part in raw.split(',') {
                let t = part.trim();
                if !t.is_empty() {
                    specs.push(t.to_string());
                }
            }
        }
        JsonValue::Array(arr) => {
            for item in arr {
                let raw = item
                    .as_str()
                    .ok_or_else(|| "ranges items must be strings".to_string())?;
                for part in raw.split(',') {
                    let t = part.trim();
                    if !t.is_empty() {
                        specs.push(t.to_string());
                    }
                }
            }
        }
        _ => return Err("ranges must be a string or array of strings".to_string()),
    }
    if specs.is_empty() {
        return Err("ranges must not be empty".to_string());
    }
    if specs.len() > 20 {
        return Err("ranges supports at most 20 intervals".to_string());
    }
    let mut parsed: Vec<(usize, usize)> = specs
        .iter()
        .map(|sp| parse_single_range(sp))
        .collect::<Result<Vec<_>, _>>()?;
    parsed.sort_by_key(|&(s, e)| (s, e));
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(parsed.len());
    for (s, e) in parsed {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 + 1 {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }
    Ok(merged)
}

pub fn exec_file_read(args: &JsonValue) -> Result<JsonValue, ToolCallError> {
    let raw_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("path is required"))?;
    let cwd = args.get("cwd").and_then(|v| v.as_str());
    let parsed_ranges = match args.get("ranges") {
        Some(v) if !matches!(v, JsonValue::Null) => {
            Some(parse_ranges_arg(v).map_err(ToolCallError::simple)?)
        }
        _ => None,
    };

    let (target, _) = validate_target_path(raw_path, cwd, false).map_err(|e| {
        log_blocked_activity("file_read", &e);
        ToolCallError::simple(e)
    })?;
    let (raw, _) = read_regular_bytes(&target).map_err(ToolCallError::simple)?;
    let sha = sha256_hex(&raw);
    let decoded = decode_text_bytes(&raw, &target).map_err(ToolCallError::simple)?;

    let mut lines: Vec<&str> = decoded.text.split('\n').collect();
    if decoded.text.ends_with('\n') && lines.last() == Some(&"") {
        lines.pop();
    }
    let total_lines = lines.len();

    if let Some(ranges) = parsed_ranges {
        let mut chunks: Vec<String> = Vec::new();
        let mut truncated_lines = false;
        let mut truncated = false;
        let mut used_chars = 0usize;

        for (start, end) in &ranges {
            let s_idx = (*start - 1).min(total_lines);
            let e_idx = (*end).min(total_lines);
            let mut range_lines = Vec::new();
            for idx in s_idx..e_idx {
                let raw_line = lines[idx];
                let formatted = format!("{}|{}", idx + 1, raw_line);
                if formatted.chars().count() > MAX_LINE_LENGTH {
                    truncated_lines = true;
                }
                if used_chars + formatted.len() + 1 > READ_CHAR_BUDGET
                    && (!chunks.is_empty() || !range_lines.is_empty())
                {
                    truncated = true;
                    break;
                }
                used_chars += formatted.len() + 1;
                range_lines.push(formatted);
            }
            if !range_lines.is_empty() {
                chunks.push(range_lines.join("\n"));
            }
            if truncated {
                break;
            }
        }

        let joined = chunks.join("\n...\n");
        let (guarded_text, guard_spilled, log_path) =
            apply_output_guard(&joined, OUTPUT_GUARD_MAX_BYTES, "file_read");
        if guard_spilled {
            truncated = true;
        }
        let mut out_entries = vec![
            ("path", s(&target.to_string_lossy())),
            ("sha256", s(&sha)),
            ("totalLines", JsonValue::int(total_lines as i64)),
            ("rangesCount", JsonValue::int(ranges.len() as i64)),
            ("truncated", JsonValue::Bool(truncated)),
            ("truncatedLines", JsonValue::Bool(truncated_lines)),
            ("text", s(&guarded_text)),
        ];
        if let Some(lp) = log_path {
            out_entries.push(("logPath", s(&lp)));
        }
        return Ok(JsonValue::obj(out_entries));
    }

    let offset = args
        .get("offset")
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
        .max(1) as usize;
    let limit = (args
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(DEFAULT_READ_LIMIT as i64)
        .clamp(1, MAX_READ_LIMIT as i64)) as usize;

    let start_idx = (offset - 1).min(total_lines);
    let end_idx = (start_idx + limit).min(total_lines);

    let mut out_lines = Vec::new();
    let mut used_chars = 0usize;
    let mut last_emitted = start_idx;
    let mut truncated_lines = false;
    let mut truncated = false;

    for idx in start_idx..end_idx {
        let raw_line = lines[idx];
        let formatted = format!("{}|{}", idx + 1, raw_line);
        if formatted.chars().count() > MAX_LINE_LENGTH {
            truncated_lines = true;
        }
        if !out_lines.is_empty() && used_chars + formatted.len() + 1 > READ_CHAR_BUDGET {
            truncated = true;
            break;
        }
        used_chars += formatted.len() + 1;
        out_lines.push(formatted);
        last_emitted = idx + 1;
    }
    if last_emitted < end_idx {
        truncated = true;
    }

    let next_offset = if last_emitted < total_lines {
        JsonValue::int((last_emitted + 1) as i64)
    } else {
        JsonValue::Null
    };

    let joined = out_lines.join("\n");
    let (guarded_text, guard_spilled, log_path) =
        apply_output_guard(&joined, OUTPUT_GUARD_MAX_BYTES, "file_read");
    if guard_spilled {
        truncated = true;
    }

    let mut out_entries = vec![
        ("path", s(&target.to_string_lossy())),
        ("sha256", s(&sha)),
        ("totalLines", JsonValue::int(total_lines as i64)),
        ("offset", JsonValue::int(offset as i64)),
        ("limit", JsonValue::int(limit as i64)),
        ("nextOffset", next_offset),
        ("truncated", JsonValue::Bool(truncated)),
        ("truncatedLines", JsonValue::Bool(truncated_lines)),
        ("text", s(&guarded_text)),
    ];
    if let Some(lp) = log_path {
        out_entries.push(("logPath", s(&lp)));
    }
    Ok(JsonValue::obj(out_entries))
}

pub fn exec_file_write(args: &JsonValue, port: &str) -> Result<JsonValue, ToolCallError> {
    let raw_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("path is required"))?;
    let content = args
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("content is required"))?;
    let cwd = args.get("cwd").and_then(|v| v.as_str());
    let expect_sha = args.get("expectSha256").and_then(|v| v.as_str());
    let validate_syntax = args
        .get("validateSyntax")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    let (target, cwd_canon) = validate_target_path(raw_path, cwd, true).map_err(|e| {
        log_blocked_activity("file_write", &e);
        ToolCallError::simple(e)
    })?;
    check_no_pasted_gutter(content, "content").map_err(ToolCallError::simple)?;

    let existing = load_existing_for_mutation(&target, expect_sha, false)
        .map_err(ToolCallError::simple)?;

    let normalized = content.replace("\r\n", "\n");
    validate_file_content_opts(&target, &normalized, validate_syntax).map_err(|e| {
        log_blocked_activity("file_write", &e);
        ToolCallError::simple(e)
    })?;

    let (has_bom, has_crlf, mode, created) = match &existing {
        Some((_, dec, _, m)) => (dec.has_bom, dec.has_crlf, *m, false),
        None => (false, false, 0o644, true),
    };

    let session_id = resolve_session_id(args);
    let target_str = target.to_string_lossy().into_owned();
    let prev_text = existing
        .as_ref()
        .map(|(_, d, _, _)| d.text.as_str())
        .unwrap_or("");
    let added_write = added_lines_diff(prev_text, &normalized);
    enforce_red_first_and_zero_progress(
        &session_id,
        &[target.clone()],
        &[(&target, added_write.as_str())],
        &cwd_canon,
        port,
    )
    .map_err(|e| {
        log_blocked_activity("file_write", &e);
        ToolCallError::simple(e)
    })?;
    let checkpoint_id = if !session_id.is_empty() {
        let (backup_paths, created_paths): (Vec<String>, Vec<String>) = if created {
            (Vec::new(), vec![target_str.clone()])
        } else {
            (vec![target_str.clone()], Vec::new())
        };
        agent_board_preflight(
            &session_id,
            &backup_paths,
            &created_paths,
            if created { "create" } else { "write" },
            &cwd_canon,
            port,
            args.get("challengeId").and_then(|v| v.as_str()),
            args.get("approvalToken").and_then(|v| v.as_str()),
            !created,
        )
        .map_err(|e| {
            log_blocked_activity("file_write", &e);
            ToolCallError::simple(e)
        })?
    } else {
        None
    };

    let payload = encode_with_style(&normalized, has_bom, has_crlf);
    let written_sha = write_atomic_raw(&target, &payload, mode).map_err(ToolCallError::simple)?;
    if let Some(ref cp_id) = checkpoint_id {
        seal_backup_hashes(
            cp_id,
            &[(target_str.clone(), written_sha.clone())],
            &cwd_canon,
            port,
        );
    }
    mark_session_edit(
        &session_id,
        &[target_str],
        &cwd_canon,
        checkpoint_id.as_deref(),
    );
    agent_board_post_record(
        &session_id,
        "file_write",
        if created { "create" } else { "write" },
        &target,
        &written_sha,
        &cwd_canon,
        port,
    );

    let mut out_entries = vec![
        ("path", s(&target.to_string_lossy())),
        ("sha256", s(&written_sha)),
        ("bytes", JsonValue::int(payload.len() as i64)),
        ("created", JsonValue::Bool(created)),
    ];
    if let Some(cp_id) = checkpoint_id {
        out_entries.push(("checkpointId", s(&cp_id)));
    }
    Ok(JsonValue::obj(out_entries))
}

pub fn exec_file_patch(args: &JsonValue, port: &str) -> Result<JsonValue, ToolCallError> {
    let raw_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("path is required"))?;
    let old_str = args
        .get("old")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("old is required"))?;
    let new_str = args
        .get("new")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("new is required"))?;
    let replace_all = args
        .get("replaceAll")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let dry_run = args
        .get("dryRun")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let validate_syntax = args
        .get("validateSyntax")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let expect_sha = args.get("expectSha256").and_then(|v| v.as_str());
    let cwd = args.get("cwd").and_then(|v| v.as_str());

    let (target, cwd_canon) = validate_target_path(raw_path, cwd, !dry_run).map_err(|e| {
        log_blocked_activity("file_patch", &e);
        ToolCallError::simple(e)
    })?;
    let (_, decoded, current_sha, mode) = load_existing_for_mutation(&target, expect_sha, true)
        .map_err(ToolCallError::simple)?
        .ok_or_else(|| ToolCallError::simple("File not found"))?;
    let filename = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());

    let (updated, strategy, diff) =
        apply_fuzzy_replace(&decoded.text, old_str, new_str, replace_all, &filename).map_err(
            |(msg, already)| {
                ToolCallError::with_details(
                    msg,
                    JsonValue::obj(vec![("alreadyApplied", JsonValue::Bool(already))]),
                )
            },
        )?;

    validate_file_content_opts(&target, &updated, validate_syntax).map_err(|e| {
        log_blocked_activity("file_patch", &e);
        ToolCallError::simple(e)
    })?;

    let (guarded_diff, _, diff_log) = apply_output_guard(&diff, OUTPUT_GUARD_MAX_BYTES, "diff");

    if dry_run {
        let mut out_entries = vec![
            ("path", s(&target.to_string_lossy())),
            ("strategy", s(strategy)),
            ("dryRun", JsonValue::Bool(true)),
            ("sha256", s(&current_sha)),
            ("diff", s(&guarded_diff)),
        ];
        if let Some(lp) = diff_log {
            out_entries.push(("diffLogPath", s(&lp)));
        }
        return Ok(JsonValue::obj(out_entries));
    }

    let session_id = resolve_session_id(args);
    let target_str = target.to_string_lossy().into_owned();
    let added_patch = added_lines_diff(&decoded.text, &updated);
    enforce_red_first_and_zero_progress(
        &session_id,
        &[target.clone()],
        &[(&target, added_patch.as_str())],
        &cwd_canon,
        port,
    )
    .map_err(|e| {
        log_blocked_activity("file_patch", &e);
        ToolCallError::simple(e)
    })?;
    let checkpoint_id = if !session_id.is_empty() {
        agent_board_preflight(
            &session_id,
            &[target_str.clone()],
            &[],
            "edit",
            &cwd_canon,
            port,
            args.get("challengeId").and_then(|v| v.as_str()),
            args.get("approvalToken").and_then(|v| v.as_str()),
            true,
        )
        .map_err(|e| {
            log_blocked_activity("file_patch", &e);
            ToolCallError::simple(e)
        })?
    } else {
        None
    };

    let payload = encode_with_style(&updated, decoded.has_bom, decoded.has_crlf);
    let written_sha = write_atomic_raw(&target, &payload, mode).map_err(ToolCallError::simple)?;
    if let Some(ref cp_id) = checkpoint_id {
        seal_backup_hashes(
            cp_id,
            &[(target_str.clone(), written_sha.clone())],
            &cwd_canon,
            port,
        );
    }
    mark_session_edit(
        &session_id,
        &[target_str],
        &cwd_canon,
        checkpoint_id.as_deref(),
    );
    agent_board_post_record(
        &session_id,
        "file_patch",
        "edit",
        &target,
        &written_sha,
        &cwd_canon,
        port,
    );

    let mut out_entries = vec![
        ("path", s(&target.to_string_lossy())),
        ("strategy", s(strategy)),
        ("dryRun", JsonValue::Bool(false)),
        ("sha256", s(&written_sha)),
        ("diff", s(&guarded_diff)),
    ];
    if let Some(cp_id) = checkpoint_id {
        out_entries.push(("checkpointId", s(&cp_id)));
    }
    if let Some(lp) = diff_log {
        out_entries.push(("diffLogPath", s(&lp)));
    }
    Ok(JsonValue::obj(out_entries))
}

pub fn exec_file_insert(args: &JsonValue, port: &str) -> Result<JsonValue, ToolCallError> {
    let raw_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("path is required"))?;
    let text = args
        .get("text")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("text is required"))?;
    let before = args.get("before").and_then(|v| v.as_str());
    let after = args.get("after").and_then(|v| v.as_str());
    let line = args.get("line").and_then(|v| v.as_i64());
    let dry_run = args
        .get("dryRun")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let validate_syntax = args
        .get("validateSyntax")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let expect_sha = args.get("expectSha256").and_then(|v| v.as_str());
    let cwd = args.get("cwd").and_then(|v| v.as_str());

    let (target, cwd_canon) = validate_target_path(raw_path, cwd, !dry_run).map_err(|e| {
        log_blocked_activity("file_insert", &e);
        ToolCallError::simple(e)
    })?;
    let (_, decoded, current_sha, mode) = load_existing_for_mutation(&target, expect_sha, true)
        .map_err(ToolCallError::simple)?
        .ok_or_else(|| ToolCallError::simple("File not found"))?;
    let filename = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());

    let (updated, strategy, diff) =
        apply_insert_text(&decoded.text, text, before, after, line, &filename)
            .map_err(ToolCallError::simple)?;

    validate_file_content_opts(&target, &updated, validate_syntax).map_err(|e| {
        log_blocked_activity("file_insert", &e);
        ToolCallError::simple(e)
    })?;

    let (guarded_diff, _, diff_log) = apply_output_guard(&diff, OUTPUT_GUARD_MAX_BYTES, "diff");

    if dry_run {
        let mut out_entries = vec![
            ("path", s(&target.to_string_lossy())),
            ("strategy", s(&strategy)),
            ("dryRun", JsonValue::Bool(true)),
            ("sha256", s(&current_sha)),
            ("diff", s(&guarded_diff)),
        ];
        if let Some(lp) = diff_log {
            out_entries.push(("diffLogPath", s(&lp)));
        }
        return Ok(JsonValue::obj(out_entries));
    }

    let session_id = resolve_session_id(args);
    let target_str = target.to_string_lossy().into_owned();
    let added_insert = added_lines_diff(&decoded.text, &updated);
    enforce_red_first_and_zero_progress(
        &session_id,
        &[target.clone()],
        &[(&target, added_insert.as_str())],
        &cwd_canon,
        port,
    )
    .map_err(|e| {
        log_blocked_activity("file_insert", &e);
        ToolCallError::simple(e)
    })?;
    let checkpoint_id = if !session_id.is_empty() {
        agent_board_preflight(
            &session_id,
            &[target_str.clone()],
            &[],
            "edit",
            &cwd_canon,
            port,
            args.get("challengeId").and_then(|v| v.as_str()),
            args.get("approvalToken").and_then(|v| v.as_str()),
            true,
        )
        .map_err(|e| {
            log_blocked_activity("file_insert", &e);
            ToolCallError::simple(e)
        })?
    } else {
        None
    };

    let payload = encode_with_style(&updated, decoded.has_bom, decoded.has_crlf);
    let written_sha = write_atomic_raw(&target, &payload, mode).map_err(ToolCallError::simple)?;
    if let Some(ref cp_id) = checkpoint_id {
        seal_backup_hashes(
            cp_id,
            &[(target_str.clone(), written_sha.clone())],
            &cwd_canon,
            port,
        );
    }
    mark_session_edit(
        &session_id,
        &[target_str],
        &cwd_canon,
        checkpoint_id.as_deref(),
    );
    agent_board_post_record(
        &session_id,
        "file_insert",
        "edit",
        &target,
        &written_sha,
        &cwd_canon,
        port,
    );

    let mut out_entries = vec![
        ("path", s(&target.to_string_lossy())),
        ("strategy", s(&strategy)),
        ("dryRun", JsonValue::Bool(false)),
        ("sha256", s(&written_sha)),
        ("diff", s(&guarded_diff)),
    ];
    if let Some(cp_id) = checkpoint_id {
        out_entries.push(("checkpointId", s(&cp_id)));
    }
    if let Some(lp) = diff_log {
        out_entries.push(("diffLogPath", s(&lp)));
    }
    Ok(JsonValue::obj(out_entries))
}

struct BatchTargetState {
    target: PathBuf,
    existed: bool,
    original_raw: Vec<u8>,
    original_sha: String,
    original_mode: u32,
    has_bom: bool,
    has_crlf: bool,
    overlay: String,
    created: bool,
    mutated: bool,
}

pub fn exec_file_batch(args: &JsonValue, port: &str) -> Result<JsonValue, ToolCallError> {
    let ops = args
        .get("operations")
        .and_then(|v| v.as_array())
        .ok_or_else(|| ToolCallError::simple("operations is required"))?;
    if ops.is_empty() {
        return Err(ToolCallError::simple("operations must not be empty"));
    }
    let dry_run = args
        .get("dryRun")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let validate_syntax = args
        .get("validateSyntax")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let cwd = args.get("cwd").and_then(|v| v.as_str());

    let mut cwd_canon_opt: Option<PathBuf> = None;
    let mut states: BTreeMap<PathBuf, BatchTargetState> = BTreeMap::new();
    let mut order: Vec<PathBuf> = Vec::new();
    let mut diffs: Vec<JsonValue> = Vec::new();
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();

    for (idx, op) in ops.iter().enumerate() {
        let action = op
            .get("action")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ToolCallError::simple(format!("Operation #{}: action required", idx)))?;
        let raw_path = op
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ToolCallError::simple(format!("Operation #{}: path required", idx)))?;
        let (target, cwd_canon) = validate_target_path(raw_path, cwd, !dry_run).map_err(|e| {
            log_blocked_activity("file_batch", &e);
            ToolCallError::simple(format!("Operation #{}: {}", idx, e))
        })?;
        if cwd_canon_opt.is_none() {
            cwd_canon_opt = Some(cwd_canon);
        }

        let expect_sha = op.get("expectSha256").and_then(|v| v.as_str());
        if let Some(existing_state) = states.get(&target) {
            if let Some(exp) = expect_sha {
                if existing_state.mutated || !existing_state.existed || existing_state.original_sha != exp {
                    return Err(ToolCallError::simple(format!(
                        "Operation #{}: expectSha256 mismatch on {}",
                        idx,
                        target.display()
                    )));
                }
            }
        } else {
            let loaded = load_existing_for_mutation(
                &target,
                expect_sha,
                action != "write",
            )
            .map_err(|e| ToolCallError::simple(format!("Operation #{}: {}", idx, e)))?;
            let state = match loaded {
                Some((raw, dec, cur_sha, mode)) => BatchTargetState {
                    target: target.clone(),
                    existed: true,
                    original_raw: raw,
                    original_sha: cur_sha,
                    original_mode: mode,
                    has_bom: dec.has_bom,
                    has_crlf: dec.has_crlf,
                    overlay: dec.text,
                    created: false,
                    mutated: false,
                },
                None => BatchTargetState {
                    target: target.clone(),
                    existed: false,
                    original_raw: Vec::new(),
                    original_sha: String::new(),
                    original_mode: 0o644,
                    has_bom: false,
                    has_crlf: false,
                    overlay: String::new(),
                    created: true,
                    mutated: false,
                },
            };
            states.insert(target.clone(), state);
        }
        if seen_paths.insert(target.clone()) {
            order.push(target.clone());
        }

        let filename = target
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "file".to_string());
        let st = states.get_mut(&target).unwrap();

        match action {
            "write" => {
                let content = op.get("content").and_then(|v| v.as_str()).ok_or_else(|| {
                    ToolCallError::simple(format!("Operation #{}: content required", idx))
                })?;
                check_no_pasted_gutter(content, "content")
                    .map_err(|e| ToolCallError::simple(format!("Operation #{}: {}", idx, e)))?;
                let next = content.replace("\r\n", "\n");
                let diff = build_simple_diff(&filename, &st.overlay, &next);
                let (guarded, _, _) = apply_output_guard(&diff, OUTPUT_GUARD_MAX_BYTES, "diff");
                st.overlay = next;
                st.mutated = true;
                diffs.push(s(&guarded));
            }
            "patch" => {
                let old_s = op.get("old").and_then(|v| v.as_str()).ok_or_else(|| {
                    ToolCallError::simple(format!("Operation #{}: old required", idx))
                })?;
                let new_s = op.get("new").and_then(|v| v.as_str()).ok_or_else(|| {
                    ToolCallError::simple(format!("Operation #{}: new required", idx))
                })?;
                let rep_all = op
                    .get("replaceAll")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let (next, _, diff) =
                    apply_fuzzy_replace(&st.overlay, old_s, new_s, rep_all, &filename).map_err(
                        |(msg, _)| {
                            ToolCallError::simple(format!(
                                "Operation #{} ({}): {}",
                                idx, filename, msg
                            ))
                        },
                    )?;
                let (guarded, _, _) = apply_output_guard(&diff, OUTPUT_GUARD_MAX_BYTES, "diff");
                st.overlay = next;
                st.mutated = true;
                diffs.push(s(&guarded));
            }
            "insert" => {
                let text = op.get("text").and_then(|v| v.as_str()).ok_or_else(|| {
                    ToolCallError::simple(format!("Operation #{}: text required", idx))
                })?;
                let (next, _, diff) = apply_insert_text(
                    &st.overlay,
                    text,
                    op.get("before").and_then(|v| v.as_str()),
                    op.get("after").and_then(|v| v.as_str()),
                    op.get("line").and_then(|v| v.as_i64()),
                    &filename,
                )
                .map_err(|msg| {
                    ToolCallError::simple(format!("Operation #{} ({}): {}", idx, filename, msg))
                })?;
                let (guarded, _, _) = apply_output_guard(&diff, OUTPUT_GUARD_MAX_BYTES, "diff");
                st.overlay = next;
                st.mutated = true;
                diffs.push(s(&guarded));
            }
            other => {
                return Err(ToolCallError::simple(format!(
                    "Operation #{}: unsupported action '{}'",
                    idx, other
                )));
            }
        }
    }

    for key in &order {
        let st = states.get(key).unwrap();
        validate_file_content_opts(&st.target, &st.overlay, validate_syntax).map_err(|e| {
            log_blocked_activity("file_batch", &e);
            ToolCallError::simple(format!("Validation failed for {}: {}", st.target.display(), e))
        })?;
    }

    if dry_run {
        return Ok(JsonValue::obj(vec![
            ("dryRun", JsonValue::Bool(true)),
            ("filesCount", JsonValue::int(order.len() as i64)),
            ("diffs", JsonValue::Array(diffs)),
        ]));
    }

    let cwd_canon = cwd_canon_opt.unwrap_or_else(|| PathBuf::from("."));
    let session_id = resolve_session_id(args);
    let batch_added: Vec<(PathBuf, String)> = order
        .iter()
        .map(|p| {
            let st = states.get(p).unwrap();
            let orig_text = if st.existed {
                decode_text_bytes(&st.original_raw, p)
                    .map(|d| d.text)
                    .unwrap_or_else(|_| String::from_utf8_lossy(&st.original_raw).into_owned())
            } else {
                String::new()
            };
            (p.clone(), added_lines_diff(&orig_text, &st.overlay))
        })
        .collect();
    let batch_added_refs: Vec<(&Path, &str)> = batch_added
        .iter()
        .map(|(p, txt)| (p.as_path(), txt.as_str()))
        .collect();
    enforce_red_first_and_zero_progress(
        &session_id,
        &order,
        &batch_added_refs,
        &cwd_canon,
        port,
    )
    .map_err(|e| {
        log_blocked_activity("file_batch", &e);
        ToolCallError::simple(e)
    })?;
    let mut existing_paths: Vec<String> = Vec::new();
    let mut created_paths: Vec<String> = Vec::new();
    for p in &order {
        let st = states.get(p).unwrap();
        let ps = p.to_string_lossy().into_owned();
        if st.created {
            created_paths.push(ps);
        } else {
            existing_paths.push(ps);
        }
    }
    let checkpoint_id = if !session_id.is_empty() {
        agent_board_preflight(
            &session_id,
            &existing_paths,
            &created_paths,
            "edit",
            &cwd_canon,
            port,
            args.get("challengeId").and_then(|v| v.as_str()),
            args.get("approvalToken").and_then(|v| v.as_str()),
            true,
        )
        .map_err(|e| {
            log_blocked_activity("file_batch", &e);
            ToolCallError::simple(e)
        })?
    } else {
        None
    };

    let mut committed: Vec<PathBuf> = Vec::new();
    let mut results: Vec<JsonValue> = Vec::new();
    let mut sealed_pairs: Vec<(String, String)> = Vec::new();

    for key in &order {
        let st = states.get(key).unwrap();
        let payload = encode_with_style(&st.overlay, st.has_bom, st.has_crlf);
        match write_atomic_raw(&st.target, &payload, st.original_mode) {
            Ok(written_sha) => {
                committed.push(key.clone());
                let path_s = st.target.to_string_lossy().into_owned();
                sealed_pairs.push((path_s.clone(), written_sha.clone()));
                results.push(JsonValue::obj(vec![
                    ("path", s(&path_s)),
                    ("sha256", s(&written_sha)),
                    ("created", JsonValue::Bool(st.created)),
                ]));
            }
            Err(err) => {
                let mut rolled_back = 0usize;
                let mut rb_errors: Vec<String> = Vec::new();
                for prev_key in committed.iter().rev() {
                    if let Some(prev) = states.get(prev_key) {
                        let rb_res = if prev.existed {
                            write_atomic_raw(
                                &prev.target,
                                &prev.original_raw,
                                prev.original_mode,
                            )
                            .map(|_| ())
                        } else {
                            fs::remove_file(&prev.target).map_err(|e| e.to_string())
                        };
                        match rb_res {
                            Ok(()) => rolled_back += 1,
                            Err(re) => rb_errors.push(format!("{}: {}", prev.target.display(), re)),
                        }
                    }
                }
                let rb_note = if rb_errors.is_empty() {
                    format!("rolled back {}/{} file(s)", rolled_back, committed.len())
                } else {
                    format!(
                        "rolled back {}/{} file(s); rollback errors: {}",
                        rolled_back,
                        committed.len(),
                        rb_errors.join("; ")
                    )
                };
                return Err(ToolCallError::simple(format!(
                    "Batch commit failed on {} ({}): {}",
                    st.target.display(),
                    rb_note,
                    err
                )));
            }
        }
    }

    if let Some(ref cp_id) = checkpoint_id {
        seal_backup_hashes(cp_id, &sealed_pairs, &cwd_canon, port);
    }
    let batch_paths: Vec<String> = order
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    mark_session_edit(
        &session_id,
        &batch_paths,
        &cwd_canon,
        checkpoint_id.as_deref(),
    );

    for item in &results {
        if let (Some(p), Some(sha)) = (
            item.get("path").and_then(|v| v.as_str()),
            item.get("sha256").and_then(|v| v.as_str()),
        ) {
            agent_board_post_record(
                &session_id,
                "file_batch",
                "edit",
                Path::new(p),
                sha,
                &cwd_canon,
                port,
            );
        }
    }

    let mut out_entries = vec![
        ("dryRun", JsonValue::Bool(false)),
        ("files", JsonValue::Array(results)),
        ("diffs", JsonValue::Array(diffs)),
    ];
    if let Some(cp_id) = checkpoint_id {
        out_entries.push(("checkpointId", s(&cp_id)));
    }
    Ok(JsonValue::obj(out_entries))
}

fn is_rust_char_literal_at(bytes: &[u8], idx: usize) -> bool {
    if idx + 2 >= bytes.len() {
        return false;
    }
    if bytes[idx + 1] == b'\\' {
        return bytes[idx + 2..]
            .iter()
            .take(10)
            .any(|&b| b == b'\'');
    }
    bytes[idx + 2] == b'\''
}

fn scan_brace_line(line: &str, is_rust: bool) -> (i32, bool) {
    let bytes = line.as_bytes();
    let mut delta = 0i32;
    let mut saw_open = false;
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if in_double {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_single {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            break;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            if let Some(end_off) = bytes[i + 2..].windows(2).position(|w| w == b"*/") {
                i = i + 2 + end_off + 2;
                continue;
            }
            break;
        }
        match b {
            b'"' => in_double = true,
            b'\'' => {
                if !is_rust || is_rust_char_literal_at(bytes, i) {
                    in_single = true;
                }
            }
            b'{' => {
                delta += 1;
                saw_open = true;
            }
            b'}' => delta -= 1,
            _ => {}
        }
        i += 1;
    }
    (delta, saw_open)
}

fn starts_with_keyword(trimmed: &str, kw: &str) -> bool {
    if let Some(rest) = trimmed.strip_prefix(kw) {
        rest.is_empty()
            || rest.starts_with(' ')
            || rest.starts_with('\t')
            || rest.starts_with('(')
            || rest.starts_with('<')
            || rest.starts_with(':')
    } else {
        false
    }
}

fn is_brace_lang_symbol(trimmed: &str) -> bool {
    if trimmed.is_empty()
        || trimmed.starts_with("//")
        || trimmed.starts_with("/*")
        || trimmed.starts_with('*')
        || trimmed.starts_with('#')
    {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "pub fn",
        "pub async fn",
        "pub struct",
        "pub enum",
        "pub trait",
        "pub mod",
        "pub type",
        "pub const",
        "pub(crate) fn",
        "pub(crate) struct",
        "pub(crate) enum",
        "pub(crate) trait",
        "pub(crate) mod",
        "fn",
        "async fn",
        "struct",
        "enum",
        "impl",
        "trait",
        "mod",
        "export default function",
        "export async function",
        "export function",
        "export class",
        "export interface",
        "export type",
        "export const",
        "export enum",
        "async function",
        "function",
        "class",
        "interface",
        "func",
        "module",
        "macromodule",
        "package",
    ];
    for p in PREFIXES {
        if starts_with_keyword(trimmed, p) {
            if *p == "export const" || *p == "pub const" {
                return trimmed.contains("=>")
                    || trimmed.contains("function")
                    || trimmed.contains("class ");
            }
            return true;
        }
    }
    if (trimmed.starts_with("const ") || trimmed.starts_with("let "))
        && (trimmed.contains("=>") || trimmed.contains("= function") || trimmed.contains("= async"))
    {
        return true;
    }
    if (trimmed.starts_with("type ") || trimmed.starts_with("export type "))
        && trimmed.contains('=')
    {
        return true;
    }
    false
}

fn find_brace_span_end(lines: &[&str], start_idx: usize, is_rust: bool) -> Option<usize> {
    let mut depth = 0i32;
    let mut saw_open = false;
    let max_scan = (start_idx + 1500).min(lines.len());
    for idx in start_idx..max_scan {
        let (delta, line_saw_open) = scan_brace_line(lines[idx], is_rust);
        if !saw_open && line_saw_open {
            saw_open = true;
        }
        depth += delta;
        if saw_open && depth <= 0 {
            return Some(idx + 1);
        }
        if idx == start_idx + 2 && !saw_open {
            return None;
        }
    }
    None
}

fn clean_sig(line: &str) -> String {
    let trimmed = line.trim();
    let cut = trimmed.trim_end_matches('{').trim();
    clamp_line_chars(cut, 120)
}

fn extract_outline_items(lines: &[&str], ext: &str) -> Vec<String> {
    let mut items = Vec::new();
    match ext {
        "md" | "markdown" => {
            let mut in_fence = false;
            for (idx, line) in lines.iter().enumerate() {
                let t = line.trim();
                if t.starts_with("```") || t.starts_with("~~~") {
                    in_fence = !in_fence;
                    continue;
                }
                if !in_fence && t.starts_with('#') {
                    items.push(format!("L{}: {}", idx + 1, clamp_line_chars(t, 120)));
                }
            }
        }
        "json" => {
            let mut depth = 0i32;
            let mut in_str = false;
            let mut top_key_start: Option<(usize, String)> = None;
            for (idx, line) in lines.iter().enumerate() {
                let chars: Vec<char> = line.chars().collect();
                let mut i = 0usize;
                let line_trim = line.trim();
                if depth == 1 && !in_str && line_trim.starts_with('"') {
                    if let Some(colon_pos) = line_trim.find("\":") {
                        let key_name = &line_trim[..=colon_pos];
                        if top_key_start.is_none() {
                            top_key_start = Some((idx + 1, key_name.to_string()));
                        }
                    }
                }
                let mut opened_this_line = false;
                while i < chars.len() {
                    let c = chars[i];
                    if in_str {
                        if c == '\\' {
                            i += 2;
                            continue;
                        }
                        if c == '"' {
                            in_str = false;
                        }
                    } else {
                        match c {
                            '"' => in_str = true,
                            '{' | '[' => {
                                depth += 1;
                                opened_this_line = true;
                            }
                            '}' | ']' => {
                                depth -= 1;
                                if depth == 1 {
                                    if let Some((start_ln, key_name)) = top_key_start.take() {
                                        if idx + 1 > start_ln {
                                            items.push(format!(
                                                "L{}-L{}: {}",
                                                start_ln,
                                                idx + 1,
                                                key_name
                                            ));
                                        } else {
                                            items.push(format!("L{}: {}", start_ln, key_name));
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    i += 1;
                }
                if depth == 1 && !opened_this_line && !line_trim.ends_with(':') {
                    if let Some((start_ln, key_name)) = top_key_start.take() {
                        items.push(format!("L{}: {}", start_ln, key_name));
                    }
                }
            }
        }
        "py" => {
            for (idx, line) in lines.iter().enumerate() {
                let trimmed = line.trim_start();
                if starts_with_keyword(trimmed, "def")
                    || starts_with_keyword(trimmed, "async def")
                    || starts_with_keyword(trimmed, "class")
                {
                    let sym_indent = line.len() - trimmed.len();
                    let mut end_ln = idx + 1;
                    for j in (idx + 1)..lines.len() {
                        let nxt = lines[j];
                        let nxt_trim = nxt.trim();
                        if nxt_trim.is_empty() || nxt_trim.starts_with('#') {
                            continue;
                        }
                        let nxt_indent = nxt.len() - nxt.trim_start().len();
                        if nxt_indent <= sym_indent {
                            break;
                        }
                        end_ln = j + 1;
                    }
                    let sig = clean_sig(trimmed.trim_end_matches(':'));
                    if end_ln > idx + 1 {
                        items.push(format!("L{}-L{}: {}", idx + 1, end_ln, sig));
                    } else {
                        items.push(format!("L{}: {}", idx + 1, sig));
                    }
                }
            }
        }
        "v" | "sv" => {
            for (idx, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                let kw = if starts_with_keyword(trimmed, "module") {
                    Some(("module", "endmodule"))
                } else if starts_with_keyword(trimmed, "macromodule") {
                    Some(("macromodule", "endmodule"))
                } else if starts_with_keyword(trimmed, "interface") {
                    Some(("interface", "endinterface"))
                } else if starts_with_keyword(trimmed, "package") {
                    Some(("package", "endpackage"))
                } else if starts_with_keyword(trimmed, "function") {
                    Some(("function", "endfunction"))
                } else if starts_with_keyword(trimmed, "task") {
                    Some(("task", "endtask"))
                } else {
                    None
                };
                if let Some((_, end_kw)) = kw {
                    let mut end_ln = None;
                    for j in (idx + 1)..lines.len() {
                        if starts_with_keyword(lines[j].trim(), end_kw) {
                            end_ln = Some(j + 1);
                            break;
                        }
                    }
                    let sig = clean_sig(trimmed);
                    match end_ln {
                        Some(e) => items.push(format!("L{}-L{}: {}", idx + 1, e, sig)),
                        None => items.push(format!("L{}: {}", idx + 1, sig)),
                    }
                }
            }
        }
        _ => {
            let is_rust = ext == "rs";
            let mut in_block_comment = false;
            for (idx, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                if in_block_comment {
                    if trimmed.contains("*/") {
                        in_block_comment = false;
                    }
                    continue;
                }
                if trimmed.starts_with("/*") && !trimmed.contains("*/") {
                    in_block_comment = true;
                    continue;
                }
                if is_brace_lang_symbol(trimmed) {
                    let sig = clean_sig(trimmed);
                    if let Some(end_ln) = find_brace_span_end(lines, idx, is_rust) {
                        items.push(format!("L{}-L{}: {}", idx + 1, end_ln, sig));
                    } else {
                        items.push(format!("L{}: {}", idx + 1, sig));
                    }
                }
            }
        }
    }
    items
}

pub fn exec_fs_outline(args: &JsonValue) -> Result<JsonValue, ToolCallError> {
    let raw_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ToolCallError::simple("path is required"))?;
    let cwd = args.get("cwd").and_then(|v| v.as_str());
    let (target, _) = validate_target_path(raw_path, cwd, false).map_err(|e| {
        log_blocked_activity("fs_outline", &e);
        ToolCallError::simple(e)
    })?;
    let (raw, _) = read_regular_bytes(&target).map_err(ToolCallError::simple)?;
    let sha = sha256_hex(&raw);
    let decoded = decode_text_bytes(&raw, &target).map_err(ToolCallError::simple)?;

    let mut lines: Vec<&str> = decoded.text.split('\n').collect();
    if decoded.text.ends_with('\n') && lines.last() == Some(&"") {
        lines.pop();
    }
    let total_lines = lines.len();
    let ext = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();

    let all_items = extract_outline_items(&lines, &ext);
    let max_items = 80usize;
    let mut truncated = all_items.len() > max_items;
    let capped: Vec<String> = all_items.into_iter().take(max_items).collect();
    let joined = capped.join("\n");
    let (guarded, guard_spilled, log_path) =
        apply_output_guard(&joined, OUTPUT_GUARD_MAX_BYTES, "fs_outline");
    if guard_spilled {
        truncated = true;
    }

    let mut out_entries = vec![
        ("path", s(&target.to_string_lossy())),
        ("sha256", s(&sha)),
        ("totalLines", JsonValue::int(total_lines as i64)),
        ("outline", s(&guarded)),
        ("truncated", JsonValue::Bool(truncated)),
    ];
    if let Some(lp) = log_path {
        out_entries.push(("logPath", s(&lp)));
    }
    Ok(JsonValue::obj(out_entries))
}

fn find_enclosing_symbol(lines: &[String], line_1based: usize, is_rust: bool) -> Option<String> {
    if line_1based == 0 || lines.is_empty() {
        return None;
    }
    let idx = (line_1based - 1).min(lines.len() - 1);
    let start = idx.saturating_sub(120);
    let target_indent = lines[idx].len() - lines[idx].trim_start().len();
    let mut balance = 0i32;
    for j in (start..=idx).rev() {
        let trimmed = lines[j].trim();
        let (delta, _) = scan_brace_line(&lines[j], is_rust);
        if j < idx {
            balance -= delta;
        }
        if is_brace_lang_symbol(trimmed) {
            if j == idx || balance < 0 {
                return Some(clamp_line_chars(trimmed.trim_end_matches('{').trim(), 60));
            }
        } else if starts_with_keyword(trimmed, "def")
            || starts_with_keyword(trimmed, "async def")
            || starts_with_keyword(trimmed, "class")
        {
            let sym_indent = lines[j].len() - lines[j].trim_start().len();
            if j == idx || target_indent > sym_indent {
                return Some(clamp_line_chars(trimmed.trim_end_matches('{').trim(), 60));
            }
        }
        if j == idx && delta != 0 {
            balance -= delta;
        }
    }
    None
}

fn fallback_plain_search(
    root: &Path,
    pattern: &str,
    max_matches: usize,
) -> Vec<(String, usize, String)> {
    let mut results = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(cur) = stack.pop() {
        if results.len() >= max_matches {
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&cur) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let name = cur.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if matches!(
                name,
                "node_modules" | ".git" | "target" | ".next" | "dist" | "build" | "__pycache__" | ".venv"
            ) {
                continue;
            }
            if let Ok(entries) = fs::read_dir(&cur) {
                let mut children: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
                children.sort();
                for ch in children.into_iter().rev() {
                    stack.push(ch);
                }
            }
            continue;
        }
        if !meta.is_file() || meta.len() > 1_048_576 {
            continue;
        }
        let name = cur.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name == ".vault-key"
            || name == "package-lock.json"
            || name.ends_with(".lock")
            || cur.to_string_lossy().to_ascii_lowercase().contains(".vault-key")
        {
            continue;
        }
        let Ok(raw) = fs::read(&cur) else {
            continue;
        };
        if is_likely_binary(&raw) {
            continue;
        }
        let Ok(text) = String::from_utf8(raw) else {
            continue;
        };
        let path_str = cur.to_string_lossy().into_owned();
        for (idx, line) in text.lines().enumerate() {
            if line.contains(pattern) {
                results.push((path_str.clone(), idx + 1, line.to_string()));
                if results.len() >= max_matches {
                    break;
                }
            }
        }
    }
    results
}

pub fn exec_fs_search(args: &JsonValue) -> Result<JsonValue, ToolCallError> {
    let pattern = args
        .get("pattern")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ToolCallError::simple("pattern is required"))?;
    let raw_path = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let cwd = args.get("cwd").and_then(|v| v.as_str());
    let max_matches = args
        .get("max")
        .and_then(|v| v.as_i64())
        .unwrap_or(30)
        .clamp(1, 100) as usize;

    let (target, cwd_canon) = validate_dir_or_file_path(raw_path, cwd).map_err(|e| {
        log_blocked_activity("fs_search", &e);
        ToolCallError::simple(e)
    })?;

    let mut cmd = Command::new("rg");
    cmd.arg("--json")
        .arg("--max-count")
        .arg(max_matches.to_string())
        .arg("-g")
        .arg("!node_modules")
        .arg("-g")
        .arg("!.git")
        .arg("-g")
        .arg("!*.lock")
        .arg("-g")
        .arg("!package-lock.json")
        .arg("-g")
        .arg("!target")
        .arg("-g")
        .arg("!.next")
        .arg("--")
        .arg(pattern)
        .arg(&target)
        .current_dir(&cwd_canon);

    let mut raw_hits: Vec<(String, usize, String)> = Vec::new();
    let mut hit_truncated = false;

    match run_cmd_with_timeout(cmd, None, 5000, 16 * 1024 * 1024).map_err(ToolCallError::simple)? {
        CmdOutcome::NotFound => {
            raw_hits = fallback_plain_search(&target, pattern, max_matches + 1);
            if raw_hits.len() > max_matches {
                raw_hits.truncate(max_matches);
                hit_truncated = true;
            }
        }
        CmdOutcome::TimedOut => {
            return Err(ToolCallError::simple("fs_search timed out after 5s"));
        }
        CmdOutcome::Done(code, stdout, stderr) => {
            if code > 1 {
                let err_msg = stderr.trim();
                return Err(ToolCallError::simple(if err_msg.is_empty() {
                    "rg search failed".to_string()
                } else {
                    err_msg.to_string()
                }));
            }
            for line in stdout.lines() {
                if let Ok(parsed) = json::parse(line) {
                    if parsed.get("type").and_then(|v| v.as_str()) != Some("match") {
                        continue;
                    }
                    let Some(data) = parsed.get("data") else {
                        continue;
                    };
                    let fpath = data
                        .get("path")
                        .and_then(|p| p.get("text"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if fpath.is_empty() || fpath.to_ascii_lowercase().contains(".vault-key") {
                        continue;
                    }
                    let ln = data
                        .get("line_number")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(1)
                        .max(1) as usize;
                    let txt = data
                        .get("lines")
                        .and_then(|l| l.get("text"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim_end_matches(&['\r', '\n'][..])
                        .to_string();
                    if raw_hits.len() >= max_matches {
                        hit_truncated = true;
                        break;
                    }
                    raw_hits.push((fpath, ln, txt));
                }
            }
        }
    }

    let mut file_cache: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut match_objs: Vec<JsonValue> = Vec::with_capacity(raw_hits.len());
    let mut formatted_lines: Vec<String> = Vec::with_capacity(raw_hits.len());

    for (fpath, ln, txt) in &raw_hits {
        let rel_or_abs = Path::new(fpath);
        let full_path = if rel_or_abs.is_absolute() {
            rel_or_abs.to_path_buf()
        } else {
            cwd_canon.join(rel_or_abs)
        };
        if !file_cache.contains_key(fpath) && file_cache.len() < 30 {
            if let Ok(meta) = fs::symlink_metadata(&full_path) {
                if meta.is_file() && meta.len() <= 512 * 1024 {
                    if let Ok(content) = fs::read_to_string(&full_path) {
                        file_cache.insert(
                            fpath.clone(),
                            content.lines().map(|l| l.to_string()).collect(),
                        );
                    }
                }
            }
        }
        let is_rust = full_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("rs"));
        let enclosing = file_cache
            .get(fpath)
            .and_then(|flines| find_enclosing_symbol(flines, *ln, is_rust));
        let clean_txt = clamp_line_chars(txt.trim(), 240);
        let formatted = match &enclosing {
            Some(enc) => format!("{}:{} [{}]: {}", fpath, ln, enc, clean_txt),
            None => format!("{}:{}: {}", fpath, ln, clean_txt),
        };
        formatted_lines.push(formatted);
        let mut obj_entries = vec![
            ("path", s(fpath)),
            ("line", JsonValue::int(*ln as i64)),
            ("text", s(&clean_txt)),
        ];
        if let Some(enc) = enclosing {
            obj_entries.push(("enclosing", s(&enc)));
        }
        match_objs.push(JsonValue::obj(obj_entries));
    }

    let count = match_objs.len();
    let joined = formatted_lines.join("\n");
    let (guarded, guard_spilled, log_path) =
        apply_output_guard(&joined, OUTPUT_GUARD_MAX_BYTES, "fs_search");
    let truncated = hit_truncated || guard_spilled;

    let mut out_entries = vec![
        ("matches", JsonValue::Array(match_objs)),
        ("count", JsonValue::int(count as i64)),
        ("truncated", JsonValue::Bool(truncated)),
        ("text", s(&guarded)),
    ];
    if let Some(lp) = log_path {
        out_entries.push(("logPath", s(&lp)));
    }
    Ok(JsonValue::obj(out_entries))
}

#[cfg(unix)]
extern "C" {
    fn setpgid(pid: i32, pgid: i32) -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
}

fn nfkc_fullwidth_cmd(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let code = ch as u32;
        if (0xFF01..=0xFF5E).contains(&code) {
            if let Some(mapped) = char::from_u32(code - 0xFEE0) {
                out.push(mapped);
                continue;
            }
        } else if code == 0x3000 {
            out.push(' ');
            continue;
        }
        out.push(ch);
    }
    out
}

fn strip_ansi_nul_cmd(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0 {
            i += 1;
            continue;
        }
        if bytes[i] == 0x1B && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            let mut j = i + 2;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b';') {
                j += 1;
            }
            if j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                i = j + 1;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn normalize_cmd_for_hardline(command: &str) -> String {
    let s1 = nfkc_fullwidth_cmd(command);
    let s2 = strip_ansi_nul_cmd(&s1);
    let s3 = s2.replace("\\\r\n", "").replace("\\\n", "");
    let s4 = s3.replace("$IFS", " ").replace("${IFS}", " ");
    s4.replace("''", "").replace("\"\"", "")
}

fn is_cmd_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn match_rm_root_cmd(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        let word_start = i == 0 || !is_cmd_word_byte(bytes[i - 1]);
        if word_start
            && bytes[i..].starts_with(b"rm")
            && (i + 2 == bytes.len() || !is_cmd_word_byte(bytes[i + 2]))
        {
            let mut j = i + 2;
            let ws1 = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws1 && j < bytes.len() && bytes[j] == b'-' {
                j += 1;
                let fs = j;
                while j < bytes.len() && bytes[j].is_ascii_lowercase() {
                    j += 1;
                }
                let flags = &bytes[fs..j];
                if flags.contains(&b'r') && flags.contains(&b'f') {
                    let ws2 = j;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j > ws2 && j < bytes.len() && bytes[j] == b'/' {
                        let next = bytes.get(j + 1).copied();
                        if next.is_none()
                            || next == Some(b'*')
                            || next.is_some_and(|b| {
                                b.is_ascii_whitespace() || matches!(b, b';' | b'&' | b'|')
                            })
                        {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

fn is_raw_dev(slice: &[u8]) -> bool {
    if !slice.starts_with(b"/dev/") {
        return false;
    }
    let rest = &slice[5..];
    for p in &[
        &b"sd"[..],
        &b"nvme"[..],
        &b"hd"[..],
        &b"mmcblk"[..],
        &b"vd"[..],
        &b"xvd"[..],
    ] {
        if rest.starts_with(p) {
            return true;
        }
    }
    false
}

fn check_git_hardline(s: &str) -> Option<&'static str> {
    let tokens = match shlex_split(s) {
        Ok(t) => t,
        Err(()) => s.split_whitespace().map(str::to_string).collect(),
    };
    let mut seg: Vec<&str> = Vec::new();
    for tok in &tokens {
        if matches!(tok.as_str(), "&&" | "||" | ";" | "|") {
            if let Some(hit) = check_git_segment(&seg) {
                return Some(hit);
            }
            seg.clear();
        } else {
            seg.push(tok.as_str());
        }
    }
    check_git_segment(&seg)
}

fn check_git_segment(seg: &[&str]) -> Option<&'static str> {
    if seg.is_empty() {
        return None;
    }
    let mut idx = 0usize;
    if seg[idx] == "sudo" {
        idx += 1;
    }
    if idx >= seg.len() {
        return None;
    }
    let bin = Path::new(seg[idx])
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(seg[idx]);
    if bin != "git" {
        return None;
    }
    let rest = &seg[idx + 1..];
    if rest.first().copied() == Some("reset") && rest.iter().any(|&a| a == "--hard") {
        return Some("git reset --hard");
    }
    if rest.first().copied() == Some("push")
        && rest.iter().any(|&a| a == "--force" || a == "-f")
    {
        return Some("git push --force");
    }
    None
}

fn check_hardline_candidate_mcp(s: &str) -> Option<&'static str> {
    let lower = s.to_ascii_lowercase();
    if lower.contains(".vault-key") {
        return Some("vault-key access");
    }
    if match_rm_root_cmd(s) {
        return Some("rm -rf root/wildcard");
    }
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'>' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if is_raw_dev(&bytes[j..]) {
                return Some("raw device redirect");
            }
        }
        if (i == 0 || !is_cmd_word_byte(bytes[i - 1]))
            && bytes[i..].starts_with(b"dd")
            && (i + 2 == bytes.len() || !is_cmd_word_byte(bytes[i + 2]))
        {
            for k in (i + 2)..bytes.len() {
                if bytes[k] == b'\n' {
                    break;
                }
                if (k == 0 || !is_cmd_word_byte(bytes[k - 1]))
                    && bytes[k..].starts_with(b"of=")
                    && is_raw_dev(&bytes[k + 3..])
                {
                    return Some("raw disk wipe via dd");
                }
            }
        }
        if (i == 0 || matches!(bytes[i - 1], b';' | b'&' | b'|' | b'\n' | b' ' | b'\t'))
            && bytes[i..].starts_with(b"mkfs")
            && (i + 4 == bytes.len() || bytes[i + 4] == b'.' || !is_cmd_word_byte(bytes[i + 4]))
        {
            return Some("filesystem format");
        }
        if (i == 0 || matches!(bytes[i - 1], b';' | b'&' | b'|' | b'\n' | b' ' | b'\t'))
            && bytes[i..].starts_with(b"kill")
        {
            let mut j = i + 4;
            let ws = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws && bytes[j..].starts_with(b"-1") && (j + 2 == bytes.len() || !is_cmd_word_byte(bytes[j + 2])) {
                return Some("kill all processes");
            }
        }
        for pc in &[&b"shutdown"[..], &b"reboot"[..], &b"halt"[..], &b"poweroff"[..]] {
            if (i == 0 || matches!(bytes[i - 1], b';' | b'&' | b'|' | b'\n' | b' ' | b'\t'))
                && bytes[i..].starts_with(pc)
                && (i + pc.len() == bytes.len() || !is_cmd_word_byte(bytes[i + pc.len()]))
            {
                let next_ch = bytes.get(i + pc.len()).copied();
                if next_ch != Some(b'-') && next_ch != Some(b'.') {
                    return Some("host power control");
                }
            }
        }
    }
    let compact: String = s.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if compact.contains(":(){:|:&};:") {
        return Some("fork bomb");
    }
    check_git_hardline(s)
}

pub fn detect_hardline_command_for_mcp(command: &str) -> Option<&'static str> {
    if command.is_empty() {
        return None;
    }
    if command.chars().count() > 128_000 {
        return Some("command exceeds hardline parser budget (128000 chars)");
    }
    if let Some(hit) = check_hardline_candidate_mcp(command) {
        return Some(hit);
    }
    let norm = normalize_cmd_for_hardline(command);
    check_hardline_candidate_mcp(&norm)
}

fn agent_board_preflight_cmd(
    session_id: &str,
    command: &str,
    cwd: &Path,
    port: &str,
    challenge_id: Option<&str>,
    approval_token: Option<&str>,
) -> Result<(), String> {
    let mut entries = vec![
        ("action", s("conflict.check")),
        ("sessionId", s(session_id)),
        ("paths", JsonValue::Array(Vec::new())),
        ("command", s(command)),
        ("cwd", s(&cwd.to_string_lossy())),
        ("projectRoot", s(&cwd.to_string_lossy())),
    ];
    if let (Some(cid), Some(tok)) = (challenge_id, approval_token) {
        if !cid.is_empty() && !tok.is_empty() {
            entries.push(("challengeId", s(cid)));
            entries.push(("approvalToken", s(tok)));
        }
    }
    let req = JsonValue::obj(entries);
    let res_opt = match request_api_pooled("POST", "/api/native-agents", Some(&req), port, BOARD_TIMEOUT_MS) {
        Ok((status, body)) if (200..300).contains(&status) => json::parse(&body).ok(),
        Ok((status, body)) => {
            let msg = json::parse(&body)
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
                .unwrap_or_else(|| format!("HTTP {}", status));
            return Err(format!("[BLOCK] Agent Board preflight failed ({}): {}", status, msg));
        }
        Err(_) => None,
    };
    if let Some(res) = res_opt {
        if res.get("taintBlocked").and_then(|v| v.as_bool()).unwrap_or(false) {
            let reason = res
                .get("taintBlockReason")
                .and_then(|v| v.as_str())
                .unwrap_or("tainted session");
            return Err(format!("[BLOCK] Agent Board taint guard blocked: {}", reason));
        }
        if let Some(guard_arr) = res.get("shellGuard").and_then(|v| v.as_array()) {
            for item in guard_arr {
                if item.get("verdict").and_then(|v| v.as_str()) == Some("block") {
                    let reason = item
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("shellGuard blocked command");
                    return Err(format!("[BLOCK] {}", reason));
                }
            }
        }
        let policy = res
            .get("policy")
            .or_else(|| res.get("conflict_policy"))
            .and_then(|v| v.as_str())
            .unwrap_or("warn");
        let overridden = res
            .get("overridden")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let conflicts = res
            .get("conflicts")
            .and_then(|v| v.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false);
        if conflicts && policy.eq_ignore_ascii_case("block") && !overridden {
            return Err("[BLOCK] Agent Board conflict policy blocked command".to_string());
        }
    } else {
        let fail_closed = env::var("NINEROUTER_FAILSAFE")
            .map(|v| v.trim() == "fail-closed-on-delete-only")
            .unwrap_or(false);
        if fail_closed && matches!(classify_shell_effect(command), ShellEffect::Destructive) {
            return Err(
                "[BLOCK] Agent Board failsafe: server unreachable during destructive command"
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn is_failure_signal_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("error")
        || lower.contains("failed")
        || lower.contains("fail ")
        || lower.starts_with("fail")
        || lower.contains("panic")
        || lower.contains("traceback")
        || lower.contains("exception")
        || lower.contains("assert")
        || lower.contains("fatal")
        || lower.contains("errno")
        || lower.contains("-->")
        || lower.trim_start().starts_with("at ")
}

fn extract_failure_lines(text: &str, max_lines: usize) -> String {
    let all: Vec<&str> = text.lines().collect();
    if all.is_empty() {
        return String::new();
    }
    let mut picked_indices: Vec<usize> = Vec::new();
    let mut seen: HashSet<usize> = HashSet::new();
    for (idx, line) in all.iter().enumerate() {
        if is_failure_signal_line(line) {
            for k in idx..=(idx + 2).min(all.len() - 1) {
                if !all[k].trim().is_empty() && seen.insert(k) {
                    picked_indices.push(k);
                    if picked_indices.len() >= max_lines {
                        break;
                    }
                }
            }
        }
        if picked_indices.len() >= max_lines {
            break;
        }
    }
    if picked_indices.is_empty() {
        let non_empty: Vec<&str> = all.iter().copied().filter(|l| !l.trim().is_empty()).collect();
        let start = non_empty.len().saturating_sub(max_lines);
        return non_empty[start..].join("\n");
    }
    picked_indices
        .into_iter()
        .map(|i| all[i])
        .collect::<Vec<&str>>()
        .join("\n")
}

fn summarize_success_lines(text: &str, mode: &str, duration_ms: i64) -> String {
    let non_empty: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    if non_empty.is_empty() {
        return format!("{} passed ({} ms)", mode, duration_ms);
    }
    let mut chosen: Vec<&str> = non_empty
        .iter()
        .copied()
        .filter(|l| {
            let low = l.to_ascii_lowercase();
            low.contains("test result:")
                || low.contains("passed")
                || low.contains("finished")
                || low.contains("succeeded")
                || low.contains("compiled")
        })
        .take(3)
        .collect();
    if chosen.is_empty() {
        let start = non_empty.len().saturating_sub(3);
        chosen = non_empty[start..].to_vec();
    }
    format!("{} ({} ms)", chosen.join("\n"), duration_ms)
}

pub fn exec_cmd_run(args: &JsonValue, port: &str) -> Result<JsonValue, ToolCallError> {
    let command = args
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ToolCallError::simple("command is required"))?;
    let cwd_raw = args.get("cwd").and_then(|v| v.as_str());
    let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("raw");
    if !matches!(mode, "raw" | "test" | "build") {
        return Err(ToolCallError::simple("mode must be raw, test, or build"));
    }
    let timeout_sec = args
        .get("timeoutSec")
        .and_then(|v| v.as_i64())
        .unwrap_or(60)
        .clamp(1, 300) as u64;

    if let Some(reason) = detect_hardline_command_for_mcp(command) {
        let msg = format!("[BLOCK] Hardline destructive command rejected: {}", reason);
        log_blocked_activity("cmd_run", &msg);
        return Err(ToolCallError::simple(msg));
    }

    let cwd_canon = validate_cwd_only(cwd_raw).map_err(|e| {
        log_blocked_activity("cmd_run", &e);
        ToolCallError::simple(e)
    })?;

    let session_id = resolve_session_id(args);
    if !session_id.is_empty()
        && !is_override_active()
        && env::var("DISABLE_LOOP_GUARD").ok().as_deref() != Some("1")
    {
        let cwd_str = cwd_canon.to_string_lossy();
        let (shell_targets, shell_op) = parse_shell_targets(command, &cwd_str);
        let shell_effect = classify_shell_effect(command);
        let is_mutating_cmd = shell_op.is_some()
            || !shell_targets.is_empty()
            || matches!(shell_effect, ShellEffect::Mutating | ShellEffect::Destructive);
        if is_mutating_cmd && !is_verify_command(command) && mode == "raw" {
            let st = read_parsed_loop_state(&session_id);
            if st.zero_progress.auto_stopped || st.zero_progress.turns >= 3 {
                let cp_hint = if st.zero_progress.rollback_checkpoints.is_empty() {
                    "last".to_string()
                } else {
                    st.zero_progress.rollback_checkpoints.join(", ")
                };
                let msg = format!(
                    "Zero-progress 3-turn limit reached (turns={}): mutating cmd_run blocked (call fs_undo on checkpoints [{}]).",
                    st.zero_progress.turns, cp_hint
                );
                log_blocked_activity("cmd_run", &msg);
                return Err(ToolCallError::simple(msg));
            }
        }
        if !shell_targets.is_empty() && red_first_enabled() {
            if let Some(hit) = find_locked_test_hit(&session_id, &shell_targets, &cwd_canon) {
                let msg = format!(
                    "Locked Red-First: test file '{}' is read-only until failing tests pass.",
                    hit
                );
                log_blocked_activity("cmd_run", &msg);
                return Err(ToolCallError::simple(msg));
            }
            let touches_test = shell_targets.iter().any(|t| {
                let norm = normalize_loop_path(t, &cwd_canon);
                !norm.is_empty() && is_test_file_path(Path::new(&norm))
            });
            if touches_test {
                if let Some(tok) = detect_test_weakening(command) {
                    let msg = format!(
                        "Locked Red-First: test-weakening shell edit ('{}') blocked.",
                        tok
                    );
                    log_blocked_activity("cmd_run", &msg);
                    return Err(ToolCallError::simple(msg));
                }
            }
        }
    }
    if !session_id.is_empty() {
        agent_board_preflight_cmd(
            &session_id,
            command,
            &cwd_canon,
            port,
            args.get("challengeId").and_then(|v| v.as_str()),
            args.get("approvalToken").and_then(|v| v.as_str()),
        )
        .map_err(|e| {
            log_blocked_activity("cmd_run", &e);
            ToolCallError::simple(e)
        })?;
    }

    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(command)
        .current_dir(&cwd_canon)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("CI", "true")
        .env("GIT_PAGER", "cat")
        .env("PAGER", "cat")
        .env("NO_COLOR", "1")
        .env("TERM", "dumb")
        .env("DEBIAN_FRONTEND", "noninteractive")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NPM_CONFIG_YES", "true");

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            if setpgid(0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let started = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| ToolCallError::simple(format!("Failed spawning shell: {}", e)))?;
    let pid = child.id();

    let stdout_h = child
        .stdout
        .take()
        .map(|s| thread::spawn(move || read_bounded_stream(s, 2 * 1024 * 1024)));
    let stderr_h = child
        .stderr
        .take()
        .map(|s| thread::spawn(move || read_bounded_stream(s, 2 * 1024 * 1024)));

    let deadline = started + Duration::from_secs(timeout_sec);
    let mut timed_out = false;
    let mut status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    #[cfg(unix)]
                    unsafe {
                        kill(-(pid as i32), 9);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    while !timed_out {
        let out_done = stdout_h.as_ref().is_none_or(|h| h.is_finished());
        let err_done = stderr_h.as_ref().is_none_or(|h| h.is_finished());
        if out_done && err_done {
            break;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            status = None;
            #[cfg(unix)]
            unsafe {
                kill(-(pid as i32), 9);
            }
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }

    let duration_ms = started.elapsed().as_millis() as i64;
    let out_bytes = stdout_h.and_then(|h| h.join().ok()).unwrap_or_default();
    let err_bytes = stderr_h.and_then(|h| h.join().ok()).unwrap_or_default();
    let stdout_s = String::from_utf8_lossy(&out_bytes);
    let stderr_s = String::from_utf8_lossy(&err_bytes);

    let combined = match (stdout_s.is_empty(), stderr_s.is_empty()) {
        (true, true) => String::new(),
        (false, true) => stdout_s.into_owned(),
        (true, false) => stderr_s.into_owned(),
        (false, false) => format!("{}\n[stderr]\n{}", stdout_s.trim_end_matches('\n'), stderr_s),
    };
    let combined_redacted = redact_secrets_preserve_lines(&combined);
    let exit_code = if timed_out {
        124
    } else {
        status.and_then(|st| st.code()).unwrap_or(1)
    };

    let mut log_path: Option<String> = None;
    let mut strike_count = 0usize;
    let mut strike_warning = String::new();
    let mut locked_added: Vec<String> = Vec::new();
    let mut unlocked: Vec<String> = Vec::new();
    let mut zero_progress_turns = 0usize;
    let mut auto_stopped = false;

    let is_verify_mode = mode == "test" || mode == "build" || is_verify_command(command);
    let raw_text = if is_verify_mode {
        if exit_code == 0 && !timed_out {
            if !session_id.is_empty() {
                let outcome = record_verify_outcome(
                    &session_id,
                    command,
                    &cwd_canon,
                    true,
                    "",
                    mode == "test",
                );
                unlocked = outcome.unlocked;
            }
            if mode == "test" || mode == "build" {
                summarize_success_lines(&combined_redacted, mode, duration_ms)
            } else {
                combined_redacted
            }
        } else {
            log_path = write_spill_log("9r-cmd", &combined_redacted);
            let mut snippet = extract_failure_lines(&combined_redacted, 40);
            if timed_out {
                if snippet.is_empty() {
                    snippet = format!("Command timed out after {}s", timeout_sec);
                } else {
                    snippet = format!("Command timed out after {}s\n{}", timeout_sec, snippet);
                }
            }
            if !session_id.is_empty() {
                let outcome = record_verify_outcome(
                    &session_id,
                    command,
                    &cwd_canon,
                    false,
                    &snippet,
                    mode == "test",
                );
                strike_count = outcome.error_strike_count;
                strike_warning = outcome.advisory;
                locked_added = outcome.locked_added;
                zero_progress_turns = outcome.zero_progress_turns;
                auto_stopped = outcome.auto_stopped;
            }
            snippet
        }
    } else if timed_out {
        if combined_redacted.is_empty() {
            format!("Command timed out after {}s", timeout_sec)
        } else {
            format!("Command timed out after {}s\n{}", timeout_sec, combined_redacted)
        }
    } else {
        combined_redacted
    };

    let (guarded_text, _, spill_path) =
        apply_output_guard(&raw_text, OUTPUT_GUARD_MAX_BYTES, "cmd_run");
    if log_path.is_none() {
        log_path = spill_path;
    }

    let act_entry = JsonValue::obj(vec![
        ("ts", s(&utc_now_iso())),
        ("source", s("mcp")),
        ("tool", s("cmd_run")),
        ("detail", s(&redact_text(command, DETAIL_LIMIT))),
        ("status", s(if exit_code == 0 && !timed_out { "ok" } else { "err" })),
    ]);
    let _ = write_activity_entry(&act_entry);

    Ok(JsonValue::obj(vec![
        ("exitCode", JsonValue::int(exit_code as i64)),
        ("timedOut", JsonValue::Bool(timed_out)),
        ("durationMs", JsonValue::int(duration_ms)),
        (
            "logPath",
            match log_path {
                Some(p) => s(&p),
                None => JsonValue::Null,
            },
        ),
        ("text", s(&guarded_text)),
        ("errorStrikeCount", JsonValue::int(strike_count as i64)),
        ("errorStrikeWarning", s(&strike_warning)),
        (
            "lockedTestFiles",
            JsonValue::Array(locked_added.into_iter().map(|p| s(&p)).collect()),
        ),
        (
            "unlockedTestFiles",
            JsonValue::Array(unlocked.into_iter().map(|p| s(&p)).collect()),
        ),
        ("zeroProgressTurns", JsonValue::int(zero_progress_turns as i64)),
        ("autoStopped", JsonValue::Bool(auto_stopped)),
    ]))
}

fn collect_repo_tree(root: &Path) -> Vec<String> {
    const SKIP: &[&str] = &[
        "node_modules",
        ".git",
        "target",
        ".next",
        "dist",
        "build",
        "__pycache__",
        ".venv",
    ];
    let mut lines = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return lines;
    };
    let mut top: Vec<(String, bool, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if SKIP.contains(&name.as_str()) {
                return None;
            }
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            Some((name, is_dir, e.path()))
        })
        .collect();
    top.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, is_dir, path) in top {
        if lines.len() >= 36 {
            break;
        }
        if is_dir {
            lines.push(format!("  {}/", name));
            if let Ok(sub_entries) = fs::read_dir(&path) {
                let mut subs: Vec<(String, bool)> = sub_entries
                    .flatten()
                    .filter_map(|e| {
                        let sname = e.file_name().to_string_lossy().into_owned();
                        if SKIP.contains(&sname.as_str()) {
                            return None;
                        }
                        let sub_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                        Some((sname, sub_dir))
                    })
                    .collect();
                subs.sort_by(|a, b| a.0.cmp(&b.0));
                for (sname, sub_dir) in subs.into_iter().take(6) {
                    if lines.len() >= 36 {
                        break;
                    }
                    lines.push(format!("    {}{}", sname, if sub_dir { "/" } else { "" }));
                }
            }
        } else {
            lines.push(format!("  {}", name));
        }
    }
    lines
}

pub fn exec_repo_pulse(args: &JsonValue) -> Result<JsonValue, ToolCallError> {
    let cwd_raw = args.get("cwd").and_then(|v| v.as_str());
    let cwd_canon = validate_cwd_only(cwd_raw).map_err(|e| {
        log_blocked_activity("repo_pulse", &e);
        ToolCallError::simple(e)
    })?;

    let mut branch = String::new();
    let mut dirty_count = 0i64;
    let mut status_lines: Vec<String> = Vec::new();
    let mut git_status = Command::new("git");
    git_status
        .arg("-C")
        .arg(&cwd_canon)
        .arg("status")
        .arg("--short")
        .arg("--branch");
    if let Ok(CmdOutcome::Done(0, stdout, _)) = run_cmd_with_timeout(git_status, None, 500, 65536) {
        for (idx, line) in stdout.lines().enumerate() {
            if idx == 0 && line.starts_with("## ") {
                branch = line
                    .trim_start_matches("## ")
                    .split("...")
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
            } else if !line.trim().is_empty() {
                dirty_count += 1;
                if status_lines.len() < 8 {
                    status_lines.push(format!("  {}", line));
                }
            }
        }
    }

    let mut commits: Vec<String> = Vec::new();
    let mut git_log = Command::new("git");
    git_log
        .arg("-C")
        .arg(&cwd_canon)
        .arg("log")
        .arg("-n")
        .arg("3")
        .arg("--oneline");
    if let Ok(CmdOutcome::Done(0, stdout, _)) = run_cmd_with_timeout(git_log, None, 500, 32768) {
        for line in stdout.lines() {
            if !line.trim().is_empty() {
                commits.push(format!("  {}", clamp_line_chars(line, 100)));
            }
        }
    }

    let mut commands: Vec<String> = Vec::new();
    let pkg_path = cwd_canon.join("package.json");
    if pkg_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&pkg_path) {
            if let Ok(parsed) = json::parse(raw.strip_prefix('\u{feff}').unwrap_or(&raw)) {
                if let Some(scripts) = parsed.get("scripts").and_then(|v| v.as_object()) {
                    let names: Vec<&str> = scripts.iter().take(12).map(|(k, _)| k.as_str()).collect();
                    if !names.is_empty() {
                        commands.push(format!("npm scripts: {}", names.join(", ")));
                    }
                }
            }
        }
    }
    let mk_path = cwd_canon.join("Makefile");
    if mk_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&mk_path) {
            let mut targets = Vec::new();
            for line in raw.lines() {
                if line.starts_with('.') || line.starts_with('#') || line.starts_with('\t') || line.starts_with(' ') {
                    continue;
                }
                if let Some((t, rhs)) = line.split_once(':') {
                    let tn = t.trim();
                    if !tn.is_empty()
                        && !t.contains('=')
                        && !rhs.starts_with('=')
                        && tn
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                    {
                        targets.push(tn.to_string());
                        if targets.len() >= 12 {
                            break;
                        }
                    }
                }
            }
            if !targets.is_empty() {
                commands.push(format!("make: {}", targets.join(", ")));
            }
        }
    }
    if cwd_canon.join("Cargo.toml").is_file() {
        commands.push("cargo: check, test, build".to_string());
    }
    if cwd_canon.join("pyproject.toml").is_file() {
        commands.push("python: pytest, python3".to_string());
    }

    let tree = collect_repo_tree(&cwd_canon);
    let mut summary = Vec::new();
    summary.push(format!("cwd: {}", cwd_canon.display()));
    summary.push(format!(
        "git: branch={} dirty={}",
        if branch.is_empty() { "(none)" } else { &branch },
        dirty_count
    ));
    if !status_lines.is_empty() {
        summary.push("changes:".to_string());
        summary.extend(status_lines);
    }
    if !commits.is_empty() {
        summary.push("commits:".to_string());
        summary.extend(commits);
    }
    if !commands.is_empty() {
        summary.push(format!("commands: {}", commands.join(" | ")));
    }
    if !tree.is_empty() {
        summary.push("tree:".to_string());
        summary.extend(tree);
    }

    let joined = summary.join("\n");
    let (guarded, _, _) = apply_output_guard(&joined, OUTPUT_GUARD_MAX_BYTES, "repo_pulse");

    Ok(JsonValue::obj(vec![
        ("cwd", s(&cwd_canon.to_string_lossy())),
        ("branch", s(&branch)),
        ("dirtyCount", JsonValue::int(dirty_count)),
        ("text", s(&guarded)),
    ]))
}

pub fn exec_fs_undo(args: &JsonValue, port: &str) -> Result<JsonValue, ToolCallError> {
    let checkpoint_id = args
        .get("checkpointId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("last");
    if checkpoint_id.len() > 128
        || !checkpoint_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(ToolCallError::simple("Invalid checkpointId"));
    }

    let cwd_raw = args.get("cwd").and_then(|v| v.as_str());
    let cwd_canon = if cwd_raw.is_some_and(|v| !v.trim().is_empty()) {
        Some(validate_cwd_only(cwd_raw).map_err(|e| {
            log_blocked_activity("fs_undo", &e);
            ToolCallError::simple(e)
        })?)
    } else {
        None
    };

    let mut only_paths_resolved: Option<Vec<JsonValue>> = None;
    if let Some(arr) = args.get("onlyPaths").and_then(|v| v.as_array()) {
        let mut resolved_list = Vec::with_capacity(arr.len());
        for item in arr {
            let rp = item
                .as_str()
                .ok_or_else(|| ToolCallError::simple("onlyPaths entries must be strings"))?;
            let (target, _) = validate_sandbox_path(rp, cwd_raw, false, false).map_err(|e| {
                log_blocked_activity("fs_undo", &e);
                ToolCallError::simple(e)
            })?;
            resolved_list.push(s(&target.to_string_lossy()));
        }
        only_paths_resolved = Some(resolved_list);
    }

    let mut entries = vec![
        ("action", s("shadow.restore")),
        ("id", s(checkpoint_id)),
    ];
    let session_id = resolve_session_id(args);
    if !session_id.is_empty() {
        entries.push(("sessionId", s(&session_id)));
    }
    if let Some(only) = only_paths_resolved {
        if !only.is_empty() {
            entries.push(("onlyPaths", JsonValue::Array(only)));
        }
    }
    if let Some(dr) = args.get("dryRun").and_then(|v| v.as_bool()) {
        entries.push(("dryRun", JsonValue::Bool(dr)));
    }
    if let Some(f) = args.get("force").and_then(|v| v.as_bool()) {
        entries.push(("force", JsonValue::Bool(f)));
    }
    if let Some(ref cwd_path) = cwd_canon {
        let cwds = cwd_path.to_string_lossy().into_owned();
        entries.push(("cwd", s(&cwds)));
        entries.push(("projectRoot", s(&cwds)));
    }

    let body = JsonValue::obj(entries);
    let (status, text) = request_api_pooled("POST", "/api/native-agents", Some(&body), port, 5000)
        .map_err(ToolCallError::simple)?;

    let parsed = if text.trim().is_empty() {
        JsonValue::Object(Vec::new())
    } else {
        json::parse(&text).unwrap_or_else(|_| JsonValue::obj(vec![("raw", s(&text))]))
    };

    if !(200..300).contains(&status) {
        let msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .filter(|m| !m.is_empty())
            .map(|m| m.to_string())
            .unwrap_or_else(|| format!("HTTP {}", status));
        return Err(ToolCallError::with_details(msg, parsed));
    }

    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_temp_dir(label: &str) -> PathBuf {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = env::temp_dir().join(format!(
            "9router_file_ops_{}_{}_{}",
            label,
            std::process::id(),
            now
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_read_patch_insert_write_cas_and_crlf() {
        let dir = mk_temp_dir("basic");
        let file = dir.join("sample.js");
        fs::write(&file, b"const a = 1;\r\nconst b = 2;\r\n").unwrap();

        let cwd_s = dir.to_string_lossy().into_owned();
        let file_s = file.to_string_lossy().into_owned();

        let read_res = exec_file_read(&JsonValue::obj(vec![
            ("path", s(&file_s)),
            ("cwd", s(&cwd_s)),
        ]))
        .unwrap();
        let sha = read_res.get("sha256").and_then(|v| v.as_str()).unwrap().to_string();
        assert_eq!(
            read_res.get("text").and_then(|v| v.as_str()),
            Some("1|const a = 1;\n2|const b = 2;")
        );

        let patch_res = exec_file_patch(
            &JsonValue::obj(vec![
                ("path", s(&file_s)),
                ("cwd", s(&cwd_s)),
                ("old", s("1|const a = 1;")),
                ("new", s("const a = 42;")),
                ("expectSha256", s(&sha)),
            ]),
            "20128",
        )
        .unwrap();
        let sha2 = patch_res.get("sha256").and_then(|v| v.as_str()).unwrap().to_string();
        assert_ne!(sha, sha2);

        let raw_after = fs::read(&file).unwrap();
        assert_eq!(raw_after, b"const a = 42;\r\nconst b = 2;\r\n");

        let stale = exec_file_write(
            &JsonValue::obj(vec![
                ("path", s(&file_s)),
                ("cwd", s(&cwd_s)),
                ("content", s("stale")),
                ("expectSha256", s(&sha)),
            ]),
            "20128",
        );
        assert!(stale.is_err());

        let _ = exec_file_insert(
            &JsonValue::obj(vec![
                ("path", s(&file_s)),
                ("cwd", s(&cwd_s)),
                ("after", s("const a = 42;")),
                ("text", s("const mid = true;")),
                ("expectSha256", s(&sha2)),
            ]),
            "20128",
        )
        .unwrap();
        let raw_insert = fs::read(&file).unwrap();
        assert_eq!(
            raw_insert,
            b"const a = 42;\r\nconst mid = true;\r\nconst b = 2;\r\n"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_security_guards_and_batch_rollback() {
        let dir = mk_temp_dir("sec");
        let cwd_s = dir.to_string_lossy().into_owned();
        let vault = dir.join(".vault-key");
        fs::write(&vault, b"secret").unwrap();
        assert!(exec_file_read(&JsonValue::obj(vec![
            ("path", s(&vault.to_string_lossy())),
            ("cwd", s(&cwd_s)),
        ]))
        .is_err());

        let pkg = dir.join("package.json");
        assert!(exec_file_write(
            &JsonValue::obj(vec![
                ("path", s(&pkg.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("content", s("{}")),
            ]),
            "20128",
        )
        .is_err());

        let cfg = dir.join("bad.json");
        assert!(exec_file_write(
            &JsonValue::obj(vec![
                ("path", s(&cfg.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("content", s("{\"x\": NaN}")),
            ]),
            "20128",
        )
        .is_err());

        let leak = dir.join("leak.txt");
        let fake_gh = format!("{}{}", "ghp_", "0123456789abcdef0123456789abcdef0123");
        assert!(exec_file_write(
            &JsonValue::obj(vec![
                ("path", s(&leak.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("content", s(&fake_gh)),
            ]),
            "20128",
        )
        .is_err());

        #[cfg(unix)]
        {
            let target_outside = env::temp_dir().join("outside_sym_target.txt");
            fs::write(&target_outside, b"outside").unwrap();
            let sym = dir.join("link.txt");
            std::os::unix::fs::symlink(&target_outside, &sym).unwrap();
            assert!(exec_file_read(&JsonValue::obj(vec![
                ("path", s(&sym.to_string_lossy())),
                ("cwd", s(&cwd_s)),
            ]))
            .is_err());
            let _ = fs::remove_file(&target_outside);
        }

        let f1 = dir.join("a.txt");
        let f2 = dir.join("b.txt");
        fs::write(&f1, b"hello\n").unwrap();
        let bad_batch = exec_file_batch(
            &JsonValue::obj(vec![
                ("cwd", s(&cwd_s)),
                (
                    "operations",
                    JsonValue::Array(vec![
                        JsonValue::obj(vec![
                            ("action", s("write")),
                            ("path", s(&f1.to_string_lossy())),
                            ("content", s("modified\n")),
                        ]),
                        JsonValue::obj(vec![
                            ("action", s("patch")),
                            ("path", s(&f2.to_string_lossy())),
                            ("old", s("missing")),
                            ("new", s("x")),
                        ]),
                    ]),
                ),
            ]),
            "20128",
        );
        assert!(bad_batch.is_err());
        assert_eq!(fs::read(&f1).unwrap(), b"hello\n");

        assert!(exec_file_read(&JsonValue::obj(vec![
            ("path", s("passwd")),
            ("cwd", s("/etc")),
        ]))
        .is_err());

        let bare_jwt = format!("{}.{}.{}", "eyJabcdefgh", "eyJklmnopqr", "sig123456");
        assert!(exec_file_write(
            &JsonValue::obj(vec![
                ("path", s(&dir.join("jwt.txt").to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("content", s(&bare_jwt)),
            ]),
            "20128",
        )
        .is_err());

        #[cfg(unix)]
        {
            let fifo = dir.join("pipe.fifo");
            if Command::new("mkfifo").arg(&fifo).status().is_ok_and(|st| st.success()) {
                assert!(exec_file_read(&JsonValue::obj(vec![
                    ("path", s(&fifo.to_string_lossy())),
                    ("cwd", s(&cwd_s)),
                ]))
                .is_err());
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_file_read_ranges_and_output_guard() {
        let dir = mk_temp_dir("ranges_guard");
        let cwd_s = dir.to_string_lossy().into_owned();

        let numbered = dir.join("lines.txt");
        let content: String = (1..=10).map(|i| format!("line_{}\n", i)).collect();
        fs::write(&numbered, content.as_bytes()).unwrap();

        let r1 = exec_file_read(&JsonValue::obj(vec![
            ("path", s(&numbered.to_string_lossy())),
            ("cwd", s(&cwd_s)),
            ("ranges", s("2-3, 3-4, 8")),
        ]))
        .unwrap();
        assert_eq!(
            r1.get("text").and_then(|v| v.as_str()),
            Some("2|line_2\n3|line_3\n4|line_4\n...\n8|line_8")
        );

        let r2 = exec_file_read(&JsonValue::obj(vec![
            ("path", s(&numbered.to_string_lossy())),
            ("cwd", s(&cwd_s)),
            ("ranges", JsonValue::Array(vec![s("1-2"), s("9-10")])),
        ]))
        .unwrap();
        assert_eq!(
            r2.get("text").and_then(|v| v.as_str()),
            Some("1|line_1\n2|line_2\n...\n9|line_9\n10|line_10")
        );

        let too_many: Vec<JsonValue> = (1..=21).map(|i| s(&i.to_string())).collect();
        assert!(exec_file_read(&JsonValue::obj(vec![
            ("path", s(&numbered.to_string_lossy())),
            ("cwd", s(&cwd_s)),
            ("ranges", JsonValue::Array(too_many)),
        ]))
        .is_err());

        let minified = dir.join("bundle.min.js");
        let long_line = format!("var x='{}';", "a".repeat(2500));
        fs::write(&minified, long_line.as_bytes()).unwrap();
        let rm = exec_file_read(&JsonValue::obj(vec![
            ("path", s(&minified.to_string_lossy())),
            ("cwd", s(&cwd_s)),
        ]))
        .unwrap();
        let rm_txt = rm.get("text").and_then(|v| v.as_str()).unwrap();
        assert!(rm_txt.starts_with("[MINIFIED/LONG-LINE GUARD]"));
        assert!(rm_txt.contains("file_read(ranges="));
        if let Some(rm_lp) = rm.get("logPath").and_then(|v| v.as_str()) {
            let _ = fs::remove_file(rm_lp);
        }

        let fake_tok = format!("{}{}", "ghp_", "0123456789abcdef0123456789abcdef0123");
        let big_payload: String = (1..=400)
            .map(|i| format!("row_{} tok={} {}\n", i, fake_tok, "z".repeat(45)))
            .collect();
        let (guarded, spilled, log_path) =
            apply_output_guard(&big_payload, OUTPUT_GUARD_MAX_BYTES, "test_spill");
        assert!(spilled);
        assert!(guarded.contains("file_read(ranges="));
        let lp = log_path.expect("spill logPath expected");
        assert!(lp.starts_with("/tmp/9r-out-"));
        let spilled_disk = fs::read_to_string(&lp).unwrap();
        assert!(spilled_disk.lines().count() >= 400);
        assert!(!spilled_disk.contains(&fake_tok));
        assert!(spilled_disk.contains("[REDACTED_TOKEN]"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&lp).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = fs::remove_file(&lp);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_fs_outline_and_search() {
        let dir = mk_temp_dir("outline_search");
        let cwd_s = dir.to_string_lossy().into_owned();

        let py = dir.join("app.py");
        fs::write(
            &py,
            "class Worker:\n    def run(self, x):\n        return x + 1\n\ndef helper():\n    pass\n",
        )
        .unwrap();
        let out_py = exec_fs_outline(&JsonValue::obj(vec![
            ("path", s(&py.to_string_lossy())),
            ("cwd", s(&cwd_s)),
        ]))
        .unwrap();
        let py_txt = out_py.get("outline").and_then(|v| v.as_str()).unwrap();
        assert!(py_txt.contains("L1-L3: class Worker"));
        assert!(py_txt.contains("L2-L3: def run(self, x)"));
        assert!(py_txt.contains("L5-L6: def helper()"));

        let rs = dir.join("lib.rs");
        fs::write(
            &rs,
            "pub fn compute_sum<'a>(a: i32, b: i32, _s: &'a str) -> i32 {\n    let target_marker = a + b;\n    target_marker\n}\nconst OUTSIDE_CONST: &str = \"outside_marker\";\n",
        )
        .unwrap();
        let out_rs = exec_fs_outline(&JsonValue::obj(vec![
            ("path", s(&rs.to_string_lossy())),
            ("cwd", s(&cwd_s)),
        ]))
        .unwrap();
        assert!(out_rs
            .get("outline")
            .and_then(|v| v.as_str())
            .unwrap()
            .contains("L1-L4: pub fn compute_sum"));

        let out_search = exec_fs_search(&JsonValue::obj(vec![
            ("pattern", s("outside_marker")),
            ("path", s(".")),
            ("cwd", s(&cwd_s)),
        ]))
        .unwrap();
        let first_match = out_search
            .get("matches")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .unwrap();
        assert!(first_match.get("enclosing").is_none());

        let md = dir.join("README.md");
        fs::write(&md, "# Title\n```sh\n# not heading\n```\n## Sub\n").unwrap();
        let out_md = exec_fs_outline(&JsonValue::obj(vec![
            ("path", s(&md.to_string_lossy())),
            ("cwd", s(&cwd_s)),
        ]))
        .unwrap();
        let md_txt = out_md.get("outline").and_then(|v| v.as_str()).unwrap();
        assert!(md_txt.contains("L1: # Title"));
        assert!(md_txt.contains("L5: ## Sub"));
        assert!(!md_txt.contains("# not heading"));

        let js = dir.join("cfg.json");
        fs::write(&js, "{\n  \"name\": \"demo\",\n  \"scripts\": {\n    \"test\": \"vitest\"\n  }\n}\n").unwrap();
        let out_js = exec_fs_outline(&JsonValue::obj(vec![
            ("path", s(&js.to_string_lossy())),
            ("cwd", s(&cwd_s)),
        ]))
        .unwrap();
        let js_txt = out_js.get("outline").and_then(|v| v.as_str()).unwrap();
        assert!(js_txt.contains("L2: \"name\""));
        assert!(js_txt.contains("L3-L5: \"scripts\""));

        let srch = exec_fs_search(&JsonValue::obj(vec![
            ("pattern", s("target_marker")),
            ("path", s(".")),
            ("cwd", s(&cwd_s)),
            ("max", JsonValue::int(10)),
        ]))
        .unwrap();
        assert!(srch.get("count").and_then(|v| v.as_i64()).unwrap() >= 1);
        let srch_txt = srch.get("text").and_then(|v| v.as_str()).unwrap();
        assert!(srch_txt.contains("compute_sum"));
        assert!(srch_txt.contains("target_marker"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cmd_run_modes_timeout_and_hardline() {
        let dir = mk_temp_dir("cmd_run");
        let cwd_s = dir.to_string_lossy().into_owned();

        let blocked = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("rm -rf /")),
                ("cwd", s(&cwd_s)),
            ]),
            "20128",
        );
        assert!(blocked.is_err());

        let blocked_git = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("git reset --hard HEAD~1")),
                ("cwd", s(&cwd_s)),
            ]),
            "20128",
        );
        assert!(blocked_git.is_err());

        let env_check = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("printf '%s:%s' \"$CI\" \"$GIT_TERMINAL_PROMPT\"")),
                ("cwd", s(&cwd_s)),
            ]),
            "20128",
        )
        .unwrap();
        assert_eq!(env_check.get("exitCode").and_then(|v| v.as_i64()), Some(0));
        assert_eq!(env_check.get("text").and_then(|v| v.as_str()), Some("true:0"));

        let fail_res = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("echo 'ok line 1'; echo 'error: assertion failed' >&2; exit 2")),
                ("cwd", s(&cwd_s)),
                ("mode", s("test")),
            ]),
            "20128",
        )
        .unwrap();
        assert_eq!(fail_res.get("exitCode").and_then(|v| v.as_i64()), Some(2));
        assert!(fail_res
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap()
            .contains("error: assertion failed"));
        let cmd_log = fail_res
            .get("logPath")
            .and_then(|v| v.as_str())
            .expect("logPath expected for test failure");
        assert!(cmd_log.starts_with("/tmp/9r-cmd-"));
        let _ = fs::remove_file(cmd_log);

        let started = Instant::now();
        let to_res = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("sleep 30")),
                ("cwd", s(&cwd_s)),
                ("timeoutSec", JsonValue::int(1)),
            ]),
            "20128",
        )
        .unwrap();
        assert!(started.elapsed() < Duration::from_secs(6));
        assert_eq!(to_res.get("timedOut").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(to_res.get("exitCode").and_then(|v| v.as_i64()), Some(124));

        let bg_started = Instant::now();
        let bg_res = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("sleep 10 &")),
                ("cwd", s(&cwd_s)),
                ("timeoutSec", JsonValue::int(1)),
            ]),
            "20128",
        )
        .unwrap();
        assert!(bg_started.elapsed() < Duration::from_secs(4));
        assert_eq!(bg_res.get("timedOut").and_then(|v| v.as_bool()), Some(true));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_repo_pulse_and_fs_undo_validation() {
        let dir = mk_temp_dir("pulse");
        let cwd_s = dir.to_string_lossy().into_owned();
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("src").join("main.rs"), "fn main() {}\n").unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"name":"demo","scripts":{"dev":"next dev","test":"vitest"}}"#,
        )
        .unwrap();
        fs::write(dir.join("Cargo.toml"), "[package]\nname=\"demo\"\n").unwrap();
        fs::write(dir.join("Makefile"), "build:\n\techo ok\n").unwrap();

        let pulse = exec_repo_pulse(&JsonValue::obj(vec![("cwd", s(&cwd_s))])).unwrap();
        let txt = pulse.get("text").and_then(|v| v.as_str()).unwrap();
        assert!(txt.contains("npm scripts: dev, test"));
        assert!(txt.contains("cargo: check, test, build"));
        assert!(txt.contains("make: build"));
        assert!(txt.contains("src/"));

        assert!(exec_fs_undo(
            &JsonValue::obj(vec![("checkpointId", s("../bad"))]),
            "20128"
        )
        .is_err());
        assert!(exec_fs_undo(
            &JsonValue::obj(vec![
                ("cwd", s(&cwd_s)),
                ("onlyPaths", JsonValue::Array(vec![s("/etc/passwd")])),
            ]),
            "20128"
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_verify_syntax_fast_and_opt_out() {
        let dir = mk_temp_dir("syntax");
        let cwd_s = dir.to_string_lossy().into_owned();

        let yaml_bad_tab = dir.join("bad.yaml");
        assert!(verify_syntax_fast(&yaml_bad_tab, Some("a:\n\t- 1\n")).is_err());
        let yaml_bad_bracket = dir.join("bad2.yml");
        assert!(verify_syntax_fast(&yaml_bad_bracket, Some("items: [1, 2\n")).is_err());
        let yaml_ok = dir.join("ok.yaml");
        assert!(verify_syntax_fast(
            &yaml_ok,
            Some("name: demo\nscript: |\n  echo [unclosed ok in block]\nitems: [1, 2]\n")
        )
        .is_ok());

        let py_bad = dir.join("bad.py");
        assert!(verify_syntax_fast(&py_bad, Some("def broken(:\n  pass\n")).is_err());
        assert!(verify_syntax_fast(&py_bad, Some("def ok(x):\n    return x\n")).is_ok());

        let js_bad = dir.join("bad.mjs");
        assert!(verify_syntax_fast(&js_bad, Some("export function x( {")).is_err());
        assert!(verify_syntax_fast(&js_bad, Some("export const x = 1;\n")).is_ok());

        let broken_json = dir.join("broken.json");
        assert!(exec_file_write(
            &JsonValue::obj(vec![
                ("path", s(&broken_json.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("content", s("{not_json")),
                ("validateSyntax", JsonValue::Bool(false)),
            ]),
            "20128"
        )
        .is_ok());

        let fake_tok = format!("{}{}", "ghp_", "0123456789abcdef0123456789abcdef0123");
        assert!(exec_file_write(
            &JsonValue::obj(vec![
                ("path", s(&broken_json.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("content", s(&fake_tok)),
                ("validateSyntax", JsonValue::Bool(false)),
            ]),
            "20128"
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_file_ops_locked_red_first_and_zero_progress_breaker() {
        let dir = env::temp_dir().join(format!("9router_file_ops_rf_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("tests")).unwrap();
        let cwd_s = dir.to_string_lossy().into_owned();
        let sid = format!("fo-rf-sess-{}", std::process::id());
        let state_path = crate::activity::loop_state_path(&sid);
        let _ = fs::remove_file(&state_path);

        let test_file = dir.join("tests/math.test.js");
        let other_test = dir.join("tests/other.test.js");
        let src_file = dir.join("src_math.js");
        fs::write(&test_file, "it('adds', () => { throw new Error('boom'); });\n").unwrap();
        fs::write(&other_test, "it('subs', () => {});\n").unwrap();
        fs::write(&src_file, "export const add = (a, b) => a;\n").unwrap();

        mark_session_edit(
            &sid,
            &[test_file.to_string_lossy().into_owned()],
            &dir,
            None,
        );

        let fail_res = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("echo 'FAIL tests/math.test.js' >&2; exit 1")),
                ("cwd", s(&cwd_s)),
                ("mode", s("test")),
                ("sessionId", s(&sid)),
            ]),
            "20128",
        );
        assert!(fail_res.is_ok());

        let locked_patch = exec_file_patch(
            &JsonValue::obj(vec![
                ("path", s(&test_file.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("old", s("throw new Error('boom')")),
                ("new", s("return 1")),
                ("sessionId", s(&sid)),
            ]),
            "20128",
        );
        assert!(locked_patch.is_err());
        assert!(locked_patch.unwrap_err().message.contains("Locked Red-First"));

        let weaken_patch = exec_file_patch(
            &JsonValue::obj(vec![
                ("path", s(&other_test.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("old", s("it('subs'")),
                ("new", s("it.skip('subs'")),
                ("sessionId", s(&sid)),
            ]),
            "20128",
        );
        assert!(weaken_patch.is_err());
        assert!(weaken_patch.unwrap_err().message.contains("test-weakening"));

        let _ = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("echo 'FAIL tests/math.test.js' >&2; exit 1")),
                ("cwd", s(&cwd_s)),
                ("mode", s("test")),
                ("sessionId", s(&sid)),
            ]),
            "20128",
        );
        let third = exec_cmd_run(
            &JsonValue::obj(vec![
                ("command", s("echo 'FAIL tests/math.test.js' >&2; exit 1")),
                ("cwd", s(&cwd_s)),
                ("mode", s("test")),
                ("sessionId", s(&sid)),
            ]),
            "20128",
        )
        .unwrap();
        assert_eq!(third.get("autoStopped").and_then(|v| v.as_bool()), Some(true));

        let blocked_src_write = exec_file_patch(
            &JsonValue::obj(vec![
                ("path", s(&src_file.to_string_lossy())),
                ("cwd", s(&cwd_s)),
                ("old", s("=> a")),
                ("new", s("=> a + b")),
                ("sessionId", s(&sid)),
            ]),
            "20128",
        );
        assert!(blocked_src_write.is_err());
        assert!(blocked_src_write
            .unwrap_err()
            .message
            .contains("Zero-progress 3-turn limit"));

        let _ = fs::remove_file(&state_path);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_utf8_indent_and_non_ascii_expect_sha256() {
        let content = "fn demo() {\n  let x = 1;\n\u{3000}\u{00a0}\n  let y = 2;\n}\n";
        let needle = "    let x = 1;\n\u{3000}\u{00a0}\n    let y = 2;";
        let spans = find_indentation_flexible_spans(content, needle);
        assert_eq!(spans.len(), 1);
        assert_eq!(strip_ascii_indent("\u{3000}abc", 4), "\u{3000}abc");
        assert_eq!(strip_ascii_indent("  \t\u{00a0}x", 2), "\t\u{00a0}x");

        let dir = env::temp_dir().join(format!("9router_utf8_sha_{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("sample.txt");
        fs::write(&file, "hello").unwrap();

        let err_utf8 = load_existing_for_mutation(&file, Some("ăâêôơưđ-bad-sha"), true)
            .err()
            .unwrap();
        assert!(err_utf8.contains("Invalid expectSha256"));

        let err_short = load_existing_for_mutation(&file, Some("deadbeef"), true)
            .err()
            .unwrap();
        assert!(err_short.contains("Invalid expectSha256"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_failsafe_blocks_destructive_when_server_unreachable() {
        let prev = env::var("NINEROUTER_FAILSAFE").ok();
        env::set_var("NINEROUTER_FAILSAFE", "fail-closed-on-delete-only");

        let paths = vec!["/tmp/nonexistent.txt".to_string()];
        let del_res = agent_board_preflight(
            "sess-failsafe",
            &paths,
            &[],
            "delete",
            Path::new("/tmp"),
            "1",
            None,
            None,
            false,
        );
        assert!(del_res.is_err());
        assert!(del_res.unwrap_err().contains("failsafe"));

        let edit_res = agent_board_preflight(
            "sess-failsafe",
            &paths,
            &[],
            "edit",
            Path::new("/tmp"),
            "1",
            None,
            None,
            false,
        );
        assert!(edit_res.is_ok());

        let rm_res = agent_board_preflight_cmd(
            "sess-failsafe",
            "rm -rf /tmp/foo",
            Path::new("/tmp"),
            "1",
            None,
            None,
        );
        assert!(rm_res.is_err());
        assert!(rm_res.unwrap_err().contains("failsafe"));

        let ls_res = agent_board_preflight_cmd(
            "sess-failsafe",
            "ls -la",
            Path::new("/tmp"),
            "1",
            None,
            None,
        );
        assert!(ls_res.is_ok());

        match prev {
            Some(v) => env::set_var("NINEROUTER_FAILSAFE", v),
            None => env::remove_var("NINEROUTER_FAILSAFE"),
        }
    }
}
