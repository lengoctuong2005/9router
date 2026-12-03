use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::json::{self, JsonValue};
use crate::sha256::Sha256;
use crate::shell::shlex_split;

pub const ROTATE_THRESHOLD_BYTES: u64 = 4 * 1024 * 1024;
pub const KEEP_LINES: usize = 2000;
pub const DETAIL_LIMIT: usize = 220;

fn is_token_char(b: u8, allow_underscore: bool, allow_dash: bool) -> bool {
    b.is_ascii_alphanumeric()
        || (allow_underscore && b == b'_')
        || (allow_dash && b == b'-')
}

fn redact_sk(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let rest = &bytes[i..];
        if rest.starts_with(b"sk-") {
            let mut j = 3;
            while j < rest.len() && is_token_char(rest[j], true, true) {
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
                out.push_str("<REDACTED_KEY>");
                i += j;
                continue;
            }
        }
        if rest.len() >= 27 && rest[..11].eq_ignore_ascii_case(b"-----BEGIN ") {
            if let Some(end_idx) = rest[11..].windows(5).position(|w| w == b"-----") {
                let header_end = 11 + end_idx + 5;
                if let Ok(hdr) = std::str::from_utf8(&rest[11..header_end]) {
                    if hdr.to_ascii_uppercase().contains("PRIVATE KEY") {
                        out.push_str("<REDACTED_PRIVATE_KEY>");
                        i += header_end;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_gh(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let rest = &bytes[i..];
        if rest.len() >= 4
            && (rest[..4].eq_ignore_ascii_case(b"ghp_")
                || rest[..4].eq_ignore_ascii_case(b"gho_")
                || rest[..4].eq_ignore_ascii_case(b"ghu_")
                || rest[..4].eq_ignore_ascii_case(b"ghs_")
                || rest[..4].eq_ignore_ascii_case(b"ghr_"))
        {
            let mut j = 4;
            while j < rest.len() && is_token_char(rest[j], false, false) {
                j += 1;
            }
            if j - 4 >= 10 {
                out.push_str("[REDACTED_TOKEN]");
                i += j;
                continue;
            }
        } else if rest.len() >= 11 && rest[..11].eq_ignore_ascii_case(b"github_pat_") {
            let mut j = 11;
            while j < rest.len() && is_token_char(rest[j], true, false) {
                j += 1;
            }
            if j - 11 >= 10 {
                out.push_str("[REDACTED_TOKEN]");
                i += j;
                continue;
            }
        } else if rest.len() >= 23 && rest[..3].eq_ignore_ascii_case(b"hf_") {
            let mut j = 3;
            while j < rest.len() && rest[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if j - 3 >= 20 {
                out.push_str("[REDACTED_TOKEN]");
                i += j;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_jwt(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"eyJ") {
            let mut p1 = i + 3;
            while p1 < bytes.len() && is_token_char(bytes[p1], true, true) {
                p1 += 1;
            }
            if p1 - i >= 9 && p1 < bytes.len() && bytes[p1] == b'.' {
                let s2 = p1 + 1;
                let mut p2 = s2;
                while p2 < bytes.len() && is_token_char(bytes[p2], true, true) {
                    p2 += 1;
                }
                if p2 - s2 >= 6 && p2 < bytes.len() && bytes[p2] == b'.' {
                    let s3 = p2 + 1;
                    let mut p3 = s3;
                    while p3 < bytes.len() && (is_token_char(bytes[p3], true, true) || bytes[p3] == b'=') {
                        p3 += 1;
                    }
                    if p3 - s3 >= 4 {
                        out.push_str("[REDACTED_JWT]");
                        i = p3;
                        continue;
                    }
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn redact_bearer(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 6 < bytes.len() && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer") {
            let mut j = i + 6;
            let ws_start = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws_start && j < bytes.len() {
                let mut k = j;
                while k < bytes.len() {
                    let ch = input[k..].chars().next().unwrap();
                    if ch.is_whitespace() {
                        break;
                    }
                    k += ch.len_utf8();
                }
                if k > j {
                    out.push_str("Bearer [REDACTED]");
                    i = k;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn redact_kv(input: &str) -> String {
    const KEYS: &[&[u8]] = &[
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
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let prev_is_word = i > 0 && (is_word_byte(bytes[i - 1]) || bytes[i - 1] == b'-');
        let mut matched_len = 0;
        if !prev_is_word && (bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
            let mut key_end = i;
            while key_end < bytes.len() && (is_word_byte(bytes[key_end]) || bytes[key_end] == b'-') && key_end - i < 64 {
                key_end += 1;
            }
            let ident = &bytes[i..key_end];
            for &kw in KEYS {
                if ident.eq_ignore_ascii_case(kw)
                    || (ident.len() > kw.len()
                        && (ident[ident.len() - kw.len() - 1] == b'_' || ident[ident.len() - kw.len() - 1] == b'-')
                        && ident[ident.len() - kw.len()..].eq_ignore_ascii_case(kw))
                {
                    matched_len = ident.len();
                    break;
                }
            }
        }
        if matched_len > 0 {
            let mut j = i + matched_len;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b':' || bytes[j] == b'=') {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && (bytes[j] == b'\'' || bytes[j] == b'"') {
                    j += 1;
                }
                let val_start = j;
                while j < bytes.len() {
                    let ch = input[j..].chars().next().unwrap();
                    if ch.is_whitespace()
                        || matches!(ch, '\'' | '"' | ',' | ';' | '}' | '{' | ']')
                    {
                        break;
                    }
                    j += ch.len_utf8();
                }
                if j > val_start {
                    if input[val_start..j].contains("[REDACTED") {
                        out.push_str(&input[i..j]);
                    } else {
                        out.push_str(&input[i..i + matched_len]);
                        out.push_str("=[REDACTED]");
                    }
                    i = j;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn redact_text(value: &str, limit: usize) -> String {
    let s1 = redact_sk(value);
    let s2 = redact_gh(&s1);
    let s3 = redact_jwt(&s2);
    let s4 = redact_bearer(&s3);
    let s5 = redact_kv(&s4);

    let mut collapsed = String::with_capacity(s5.len());
    let mut prev_ws = true;
    for ch in s5.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                collapsed.push(' ');
                prev_ws = true;
            }
        } else {
            collapsed.push(ch);
            prev_ws = false;
        }
    }
    if collapsed.ends_with(' ') {
        collapsed.pop();
    }

    if limit == 0 {
        return String::new();
    }
    let char_count = collapsed.chars().count();
    if char_count > limit {
        let keep = limit.saturating_sub(3);
        let cut = collapsed
            .char_indices()
            .nth(keep)
            .map(|(idx, _)| idx)
            .unwrap_or(collapsed.len());
        let mut res = collapsed[..cut].to_string();
        res.push_str("...");
        res
    } else {
        collapsed
    }
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

pub fn format_utc_ms(epoch_ms: u128) -> String {
    let secs = (epoch_ms / 1000) as i64;
    let millis = (epoch_ms % 1000) as u32;
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400) as u32;
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, month, day, hour, min, sec, millis
    )
}

pub fn utc_now_iso() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format_utc_ms(ms)
}

pub fn resolve_activity_path() -> PathBuf {
    if let Ok(p) = env::var("NATIVE_ACTIVITY_PATH") {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home).join(".9router").join("activity.jsonl")
}

pub fn write_activity_entry(entry: &JsonValue) -> io::Result<()> {
    write_event_to(&resolve_activity_path(), entry)
}

pub fn write_event_to(path: &Path, entry: &JsonValue) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let mut line = entry.serialize();
    line.push('\n');

    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > ROTATE_THRESHOLD_BYTES {
            let content = fs::read(path).unwrap_or_default();
            let text = String::from_utf8_lossy(&content);
            let all_lines: Vec<&str> = text.lines().collect();
            let start = all_lines.len().saturating_sub(KEEP_LINES);
            let kept = &all_lines[start..];

            let parent = path.parent().unwrap_or_else(|| Path::new("."));
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let tmp_path = parent.join(format!(".activity.{}.{}.tmp", std::process::id(), nanos));

            let mut tmp_file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?;
            let write_res = (|| -> io::Result<()> {
                let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
                for l in kept {
                    tmp_file.write_all(l.as_bytes())?;
                    tmp_file.write_all(b"\n")?;
                }
                tmp_file.write_all(line.as_bytes())?;
                tmp_file.flush()?;
                Ok(())
            })();

            if let Err(e) = write_res {
                let _ = fs::remove_file(&tmp_path);
                return Err(e);
            }
            if let Err(e) = fs::rename(&tmp_path, path) {
                let _ = fs::remove_file(&tmp_path);
                return Err(e);
            }
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
            return Ok(());
        }
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .custom_flags(libc_nofollow_flag())
        .mode(0o600)
        .open(path)?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    file.write_all(line.as_bytes())?;
    Ok(())
}

const MAX_ERROR_STRIKES: usize = 20;
const MAX_LOCKED_TESTS: usize = 64;
const MAX_EDITED_TESTS: usize = 64;
const MAX_ROLLBACK_CHECKPOINTS: usize = 20;

#[cfg(unix)]
extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

#[cfg(unix)]
const LOCK_EX: i32 = 2;
#[cfg(unix)]
const LOCK_UN: i32 = 8;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LockedTestEntry {
    pub locked_at: i64,
    pub reason: String,
    pub sig_id: String,
    pub cmd: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ZeroProgressState {
    pub turns: usize,
    pub last_sig_id: String,
    pub last_fail_ts: i64,
    pub rollback_checkpoints: Vec<String>,
    pub auto_stopped: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct LoopState {
    pub window: Vec<String>,
    pub edit_streaks: BTreeMap<String, i64>,
    pub error_strikes: BTreeMap<String, (usize, String, i64)>,
    pub locked_tests: BTreeMap<String, LockedTestEntry>,
    pub edited_tests: Vec<String>,
    pub dirty_since_verify: bool,
    pub zero_progress: ZeroProgressState,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VerifyOutcome {
    pub locked_added: Vec<String>,
    pub unlocked: Vec<String>,
    pub zero_progress_turns: usize,
    pub auto_stopped: bool,
    pub error_strike_count: usize,
    pub advisory: String,
}

pub fn is_override_active() -> bool {
    env::var("NINEROUTER_OVERRIDE")
        .map(|v| v.trim() == "1")
        .unwrap_or(false)
}

pub fn red_first_enabled() -> bool {
    if is_override_active() {
        return false;
    }
    env::var("NINEROUTER_LOCKED_RED_FIRST")
        .map(|v| v.trim() != "0")
        .unwrap_or(true)
}

fn contains_word(haystack: &str, word: &str) -> bool {
    let hb = haystack.as_bytes();
    let wb = word.as_bytes();
    if wb.is_empty() || hb.len() < wb.len() {
        return false;
    }
    for i in 0..=hb.len() - wb.len() {
        if (i == 0 || !is_word_byte(hb[i - 1]))
            && hb[i..].starts_with(wb)
            && (i + wb.len() == hb.len() || !is_word_byte(hb[i + wb.len()]))
        {
            return true;
        }
    }
    false
}

fn contains_pair(haystack: &str, p1: &str, p2: &str) -> bool {
    let bytes = haystack.as_bytes();
    let b1 = p1.as_bytes();
    let b2 = p2.as_bytes();
    if b1.is_empty() || b2.is_empty() || bytes.len() < b1.len() + b2.len() + 1 {
        return false;
    }
    for i in 0..bytes.len() {
        if (i == 0 || !is_word_byte(bytes[i - 1])) && bytes[i..].starts_with(b1) {
            let mut j = i + b1.len();
            let ws = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws
                && bytes[j..].starts_with(b2)
                && (j + b2.len() == bytes.len() || !is_word_byte(bytes[j + b2.len()]))
            {
                return true;
            }
        }
    }
    false
}

pub fn is_test_command(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    for w in ["pytest", "unittest", "run_all_tests", "vitest", "jest"] {
        if contains_word(&lower, w) {
            return true;
        }
    }
    for (p1, p2) in [
        ("npm", "test"),
        ("pnpm", "test"),
        ("yarn", "test"),
        ("bun", "test"),
        ("cargo", "test"),
        ("go", "test"),
        ("node", "--test"),
    ] {
        if contains_pair(&lower, p1, p2) {
            return true;
        }
    }
    false
}

pub fn is_verify_command(cmd: &str) -> bool {
    if is_test_command(cmd) {
        return true;
    }
    let lower = cmd.to_ascii_lowercase();
    for w in ["py_compile", "ruff", "mypy", "eslint"] {
        if contains_word(&lower, w) {
            return true;
        }
    }
    for (p1, p2) in [("tsc", "--noemit"), ("cargo", "check")] {
        if contains_pair(&lower, p1, p2) {
            return true;
        }
    }
    false
}

pub fn is_test_file_path(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if name.is_empty() {
        return false;
    }
    if name.starts_with("test_")
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.contains("_test.")
    {
        return true;
    }
    for comp in path.components() {
        if let Component::Normal(seg) = comp {
            let s = seg.to_string_lossy().to_ascii_lowercase();
            if matches!(s.as_str(), "tests" | "__tests__" | "test" | "spec" | "specs") {
                return true;
            }
        }
    }
    false
}

fn clean_lexical_path(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::RootDir => out.push("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(seg) => out.push(seg),
            Component::Prefix(pref) => out.push(pref.as_os_str()),
        }
    }
    out
}

pub fn normalize_loop_path(raw: &str, cwd: &Path) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let expanded = if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("$HOME") || trimmed.starts_with("${HOME}") {
        let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
        let home_trim = home.trim_end_matches('/');
        if trimmed == "~" {
            home_trim.to_string()
        } else if let Some(rest) = trimmed.strip_prefix("~/") {
            format!("{}/{}", home_trim, rest)
        } else if let Some(rest) = trimmed.strip_prefix("${HOME}") {
            format!("{}{}", home_trim, rest)
        } else if let Some(rest) = trimmed.strip_prefix("$HOME") {
            if rest.is_empty() || rest.starts_with('/') {
                format!("{}{}", home_trim, rest)
            } else {
                trimmed.to_string()
            }
        } else {
            trimmed.to_string()
        }
    } else {
        trimmed.to_string()
    };
    let p = Path::new(&expanded);
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    };
    if let Ok(canon) = fs::canonicalize(&joined) {
        return canon.to_string_lossy().into_owned();
    }
    let cleaned = clean_lexical_path(&joined);
    let mut cur = cleaned.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            tail.push(name.to_os_string());
        }
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            let mut out = canon_parent;
            for seg in tail.into_iter().rev() {
                out.push(seg);
            }
            return out.to_string_lossy().into_owned();
        }
        cur = parent;
    }
    cleaned.to_string_lossy().into_owned()
}

pub fn added_lines_diff(old_text: &str, new_text: &str) -> String {
    let mut old_counts: BTreeMap<&str, usize> = BTreeMap::new();
    for line in old_text.lines() {
        *old_counts.entry(line).or_insert(0) += 1;
    }
    let mut added = Vec::new();
    for line in new_text.lines() {
        if let Some(c) = old_counts.get_mut(line) {
            if *c > 0 {
                *c -= 1;
                continue;
            }
        }
        added.push(line);
    }
    added.join("\n")
}

pub fn detect_test_weakening(added_text: &str) -> Option<&'static str> {
    for raw_line in added_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        for tok in [
            "it.skip",
            "test.skip",
            "describe.skip",
            "it.only",
            "test.only",
            "describe.only",
            ".skip(",
            ".only(",
            "@pytest.mark.skip",
            "@unittest.skip",
            "#[ignore",
        ] {
            if line.contains(tok) {
                return Some(tok);
            }
        }
        for fn_tok in ["xit(", "xdescribe(", "xtest("] {
            let bytes = line.as_bytes();
            let tb = fn_tok.as_bytes();
            if bytes.len() >= tb.len() {
                for i in 0..=bytes.len() - tb.len() {
                    if (i == 0 || !is_word_byte(bytes[i - 1])) && bytes[i..].starts_with(tb) {
                        return Some(fn_tok);
                    }
                }
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn libc_nofollow_flag() -> i32 {
    0o400000
}

#[cfg(not(target_os = "linux"))]
fn libc_nofollow_flag() -> i32 {
    0
}

pub fn loop_state_path(session_id: &str) -> PathBuf {
    let base = env::var("LOOP_GUARD_STATE_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    let mut hasher = Sha256::new();
    hasher.update(session_id.as_bytes());
    let full = hasher.finalize_hex();
    let sid = &full[..16.min(full.len())];
    base.join(format!("ag_loop_guard_{}.json", sid))
}

fn normalize_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_ws = true;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

pub fn extract_error_signature(text: &str) -> Option<(String, String)> {
    let mut picked: Vec<&str> = Vec::with_capacity(2);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.chars().all(|c| c == '-' || c == '=') {
            continue;
        }
        picked.push(trimmed);
        if picked.len() == 2 {
            break;
        }
    }
    if picked.is_empty() {
        return None;
    }
    let normalized = normalize_ws(&picked.join(" "));
    if normalized.is_empty() {
        return None;
    }
    let sample: String = normalized.chars().take(200).collect();
    let mut hasher = Sha256::new();
    hasher.update(sample.as_bytes());
    let full = hasher.finalize_hex();
    let sig_id = full[..16.min(full.len())].to_string();
    Some((sig_id, sample))
}

pub fn write_loop_state(path: &Path, out_obj: &JsonValue) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let now_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("{}.{}.tmp", std::process::id(), now_nanos));
    if let Ok(mut file) = OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(libc_nofollow_flag())
        .mode(0o600)
        .open(&tmp)
    {
        if file.write_all(out_obj.serialize().as_bytes()).is_ok() {
            let _ = fs::rename(&tmp, path);
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        } else {
            let _ = fs::remove_file(&tmp);
        }
    }
}

fn read_loop_state(path: &Path) -> Option<JsonValue> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| json::parse(&raw).ok())
        .filter(|v| matches!(v, JsonValue::Object(_)))
}

fn loop_state_from_json(parsed: Option<&JsonValue>) -> LoopState {
    let mut state = LoopState::default();
    let Some(p) = parsed else {
        return state;
    };
    if let Some(arr) = p.get("window").and_then(|v| v.as_array()) {
        state.window = arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
    }
    if let Some(entries) = p.get("edit_streaks").and_then(|v| v.as_object()) {
        for (k, v) in entries {
            if let Some(n) = v.as_i64() {
                state.edit_streaks.insert(k.clone(), n);
            }
        }
    }
    if let Some(entries) = p.get("error_strikes").and_then(|v| v.as_object()) {
        for (k, v) in entries {
            if !matches!(v, JsonValue::Object(_)) {
                continue;
            }
            let count = v.get("count").and_then(|c| c.as_i64()).unwrap_or(0).max(0) as usize;
            let sample = v
                .get("sample")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();
            let last_ts = v.get("last_ts").and_then(|t| t.as_i64()).unwrap_or(0);
            state.error_strikes.insert(k.clone(), (count, sample, last_ts));
        }
    }
    if let Some(entries) = p.get("locked_tests").and_then(|v| v.as_object()) {
        for (k, v) in entries {
            if !matches!(v, JsonValue::Object(_)) {
                continue;
            }
            state.locked_tests.insert(
                k.clone(),
                LockedTestEntry {
                    locked_at: v.get("locked_at").and_then(|x| x.as_i64()).unwrap_or(0),
                    reason: v
                        .get("reason")
                        .and_then(|x| x.as_str())
                        .unwrap_or("red_first_test_fail")
                        .to_string(),
                    sig_id: v
                        .get("sig_id")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string(),
                    cmd: v
                        .get("cmd")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string(),
                },
            );
        }
    }
    if let Some(arr) = p.get("edited_tests").and_then(|v| v.as_array()) {
        state.edited_tests = arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
    }
    state.dirty_since_verify = p
        .get("dirty_since_verify")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if let Some(zp) = p.get("zero_progress").filter(|v| matches!(v, JsonValue::Object(_))) {
        state.zero_progress.turns = zp
            .get("turns")
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
            .max(0) as usize;
        state.zero_progress.last_sig_id = zp
            .get("last_sig_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        state.zero_progress.last_fail_ts = zp
            .get("last_fail_ts")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if let Some(cps) = zp.get("rollback_checkpoints").and_then(|v| v.as_array()) {
            state.zero_progress.rollback_checkpoints = cps
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect();
        }
        state.zero_progress.auto_stopped = zp
            .get("auto_stopped")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
    }
    state.updated_at = p.get("updated_at").and_then(|v| v.as_i64()).unwrap_or(0);
    state
}

fn loop_state_to_json(state: &LoopState) -> JsonValue {
    let strikes_json = JsonValue::Object(
        state
            .error_strikes
            .iter()
            .map(|(k, (c, s, ts))| {
                (
                    k.clone(),
                    JsonValue::obj(vec![
                        ("count", JsonValue::int(*c as i64)),
                        ("sample", JsonValue::str_val(s.clone())),
                        ("last_ts", JsonValue::int(*ts)),
                    ]),
                )
            })
            .collect(),
    );
    let locked_json = JsonValue::Object(
        state
            .locked_tests
            .iter()
            .map(|(k, e)| {
                (
                    k.clone(),
                    JsonValue::obj(vec![
                        ("locked_at", JsonValue::int(e.locked_at)),
                        ("reason", JsonValue::str_val(e.reason.clone())),
                        ("sig_id", JsonValue::str_val(e.sig_id.clone())),
                        ("cmd", JsonValue::str_val(e.cmd.clone())),
                    ]),
                )
            })
            .collect(),
    );
    let zp_json = JsonValue::obj(vec![
        ("turns", JsonValue::int(state.zero_progress.turns as i64)),
        (
            "last_sig_id",
            JsonValue::str_val(state.zero_progress.last_sig_id.clone()),
        ),
        ("last_fail_ts", JsonValue::int(state.zero_progress.last_fail_ts)),
        (
            "rollback_checkpoints",
            JsonValue::Array(
                state
                    .zero_progress
                    .rollback_checkpoints
                    .iter()
                    .map(|c| JsonValue::str_val(c.clone()))
                    .collect(),
            ),
        ),
        (
            "auto_stopped",
            JsonValue::Bool(state.zero_progress.auto_stopped),
        ),
    ]);
    JsonValue::obj(vec![
        (
            "window",
            JsonValue::Array(
                state
                    .window
                    .iter()
                    .map(|w| JsonValue::str_val(w.clone()))
                    .collect(),
            ),
        ),
        (
            "edit_streaks",
            JsonValue::Object(
                state
                    .edit_streaks
                    .iter()
                    .map(|(k, v)| (k.clone(), JsonValue::int(*v)))
                    .collect(),
            ),
        ),
        ("error_strikes", strikes_json),
        ("locked_tests", locked_json),
        (
            "edited_tests",
            JsonValue::Array(
                state
                    .edited_tests
                    .iter()
                    .map(|p| JsonValue::str_val(p.clone()))
                    .collect(),
            ),
        ),
        ("dirty_since_verify", JsonValue::Bool(state.dirty_since_verify)),
        ("zero_progress", zp_json),
        ("updated_at", JsonValue::int(state.updated_at)),
    ])
}

fn now_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn read_parsed_loop_state(session_id: &str) -> LoopState {
    if session_id.is_empty() {
        return LoopState::default();
    }
    let path = loop_state_path(session_id);
    loop_state_from_json(read_loop_state(&path).as_ref())
}

pub fn update_loop_state<F, R>(session_id: &str, mutator: F) -> Option<R>
where
    F: FnOnce(&mut LoopState) -> R,
{
    if session_id.is_empty() {
        return None;
    }
    let path = loop_state_path(session_id);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let lock_path = path.with_extension("lock");
    let lock_file = OpenOptions::new()
        .write(true)
        .create(true)
        .custom_flags(libc_nofollow_flag())
        .mode(0o600)
        .open(&lock_path)
        .ok();
    #[cfg(unix)]
    if let Some(ref lf) = lock_file {
        unsafe {
            let _ = flock(lf.as_raw_fd(), LOCK_EX);
        }
    }

    let mut state = loop_state_from_json(read_loop_state(&path).as_ref());
    let res = mutator(&mut state);
    state.updated_at = now_epoch_secs();
    write_loop_state(&path, &loop_state_to_json(&state));

    #[cfg(unix)]
    if let Some(ref lf) = lock_file {
        unsafe {
            let _ = flock(lf.as_raw_fd(), LOCK_UN);
        }
    }
    Some(res)
}

fn extract_explicit_test_files_from_cmd(cmd: &str, cwd: &Path) -> Vec<String> {
    let tokens = match shlex_split(cmd) {
        Ok(t) => t,
        Err(()) => cmd.split_whitespace().map(|s| s.to_string()).collect(),
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for tok in tokens {
        let cleaned = tok.trim_matches(|c: char| matches!(c, '\'' | '"' | ',' | ';'));
        if cleaned.is_empty() || cleaned.starts_with('-') {
            continue;
        }
        let path_part = cleaned.split(':').next().unwrap_or(cleaned);
        if path_part.is_empty() {
            continue;
        }
        let p = Path::new(path_part);
        let joined = if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        };
        if joined.is_file() && is_test_file_path(&joined) {
            let norm = normalize_loop_path(path_part, cwd);
            if !norm.is_empty() && seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }
    out
}

fn extract_test_files_from_error_text(error_text: &str, cwd: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in error_text.split_whitespace() {
        let trimmed = raw.trim_matches(|c: char| {
            matches!(
                c,
                '\'' | '"' | '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | '<' | '>'
            )
        });
        if trimmed.is_empty() {
            continue;
        }
        let base = trimmed.split(':').next().unwrap_or(trimmed);
        if base.is_empty() {
            continue;
        }
        let p = Path::new(base);
        if !is_test_file_path(p) {
            continue;
        }
        let joined = if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        };
        if joined.is_file() {
            let norm = normalize_loop_path(base, cwd);
            if !norm.is_empty() && seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }
    out
}

fn apply_error_strike_in_state(state: &mut LoopState, sig_id: &str, sample: &str, now_secs: i64) -> usize {
    let new_count = state
        .error_strikes
        .get(sig_id)
        .map(|(c, _, _)| c + 1)
        .unwrap_or(1);
    state
        .error_strikes
        .insert(sig_id.to_string(), (new_count, sample.to_string(), now_secs));
    if state.error_strikes.len() > MAX_ERROR_STRIKES {
        let mut entries: Vec<(String, (usize, String, i64))> =
            std::mem::take(&mut state.error_strikes).into_iter().collect();
        entries.sort_by(|a, b| {
            b.1 .2
                .cmp(&a.1 .2)
                .then_with(|| (b.0 == sig_id).cmp(&(a.0 == sig_id)))
                .then_with(|| a.0.cmp(&b.0))
        });
        entries.truncate(MAX_ERROR_STRIKES);
        state.error_strikes = entries.into_iter().collect();
    }
    new_count
}

pub fn mark_session_edit(
    session_id: &str,
    paths: &[String],
    cwd: &Path,
    checkpoint_id: Option<&str>,
) {
    if session_id.is_empty() {
        return;
    }
    update_loop_state(session_id, |state| {
        state.dirty_since_verify = true;
        if let Some(cp) = checkpoint_id.map(str::trim).filter(|s| !s.is_empty()) {
            if !state
                .zero_progress
                .rollback_checkpoints
                .iter()
                .any(|existing| existing == cp)
            {
                state
                    .zero_progress
                    .rollback_checkpoints
                    .push(cp.to_string());
                if state.zero_progress.rollback_checkpoints.len() > MAX_ROLLBACK_CHECKPOINTS {
                    let excess = state.zero_progress.rollback_checkpoints.len() - MAX_ROLLBACK_CHECKPOINTS;
                    state.zero_progress.rollback_checkpoints.drain(..excess);
                }
            }
        }
        for raw in paths {
            let norm = normalize_loop_path(raw, cwd);
            if norm.is_empty() {
                continue;
            }
            if is_test_file_path(Path::new(&norm))
                && !state.edited_tests.iter().any(|existing| existing == &norm)
            {
                state.edited_tests.push(norm);
                if state.edited_tests.len() > MAX_EDITED_TESTS {
                    let excess = state.edited_tests.len() - MAX_EDITED_TESTS;
                    state.edited_tests.drain(..excess);
                }
            }
        }
    });
}

pub fn find_locked_test_hit(session_id: &str, targets: &[String], cwd: &Path) -> Option<String> {
    if session_id.is_empty() || targets.is_empty() || !red_first_enabled() {
        return None;
    }
    let state = read_parsed_loop_state(session_id);
    if state.locked_tests.is_empty() {
        return None;
    }
    for raw in targets {
        let norm = normalize_loop_path(raw, cwd);
        if !norm.is_empty() && state.locked_tests.contains_key(&norm) {
            return Some(norm);
        }
    }
    None
}

pub fn reset_zero_progress_for_user_prompt(session_id: &str) {
    if session_id.is_empty() {
        return;
    }
    update_loop_state(session_id, |state| {
        state.zero_progress.turns = 0;
        state.zero_progress.last_sig_id.clear();
        state.zero_progress.last_fail_ts = 0;
        state.zero_progress.auto_stopped = false;
        state.error_strikes.clear();
    });
}

pub fn consume_zero_progress_rollback_checkpoints(session_id: &str) -> Vec<String> {
    if session_id.is_empty() {
        return Vec::new();
    }
    update_loop_state(session_id, |state| {
        std::mem::take(&mut state.zero_progress.rollback_checkpoints)
    })
    .unwrap_or_default()
}

pub fn remove_zero_progress_rollback_checkpoints(session_id: &str, restored: &[String]) {
    if session_id.is_empty() || restored.is_empty() {
        return;
    }
    update_loop_state(session_id, |state| {
        state
            .zero_progress
            .rollback_checkpoints
            .retain(|cp| !restored.iter().any(|r| r == cp));
    });
}

fn is_non_exec_flag_command(cmd: &str) -> bool {
    let tokens: Vec<&str> = cmd.split_whitespace().collect();
    tokens.iter().any(|t| matches!(*t, "--help" | "-h" | "--version" | "-V" | "--list"))
}

fn is_filtered_test_run(cmd: &str) -> bool {
    let tokens: Vec<&str> = cmd.split_whitespace().collect();
    tokens.iter().any(|t| {
        *t == "-t"
            || *t == "-k"
            || *t == "--grep"
            || *t == "--filter"
            || *t == "--testNamePattern"
            || t.starts_with("--grep=")
            || t.starts_with("--filter=")
            || t.starts_with("--testNamePattern=")
    })
}

pub fn record_verify_outcome(
    session_id: &str,
    cmd: &str,
    cwd: &Path,
    passed: bool,
    error_text: &str,
    is_test_mode: bool,
) -> VerifyOutcome {
    if session_id.is_empty() {
        return VerifyOutcome::default();
    }
    if is_non_exec_flag_command(cmd) {
        return VerifyOutcome::default();
    }
    let is_test = is_test_mode || is_test_command(cmd);
    let filtered_test = is_test && is_filtered_test_run(cmd);
    let explicit_cmd_tests = if is_test {
        extract_explicit_test_files_from_cmd(cmd, cwd)
    } else {
        Vec::new()
    };
    let error_tests = if !passed && is_test {
        extract_test_files_from_error_text(error_text, cwd)
    } else {
        Vec::new()
    };
    let red_first = red_first_enabled();

    update_loop_state(session_id, |state| {
        let mut outcome = VerifyOutcome::default();
        let now_secs = now_epoch_secs();
        if passed {
            state.error_strikes.clear();
            state.edit_streaks.clear();
            state.dirty_since_verify = false;
            if is_test || state.locked_tests.is_empty() {
                state.zero_progress = ZeroProgressState::default();
            }
            if is_test {
                if !explicit_cmd_tests.is_empty() {
                    for tp in &explicit_cmd_tests {
                        if state.locked_tests.remove(tp).is_some() {
                            outcome.unlocked.push(tp.clone());
                        }
                        state.edited_tests.retain(|x| x != tp);
                    }
                } else if !filtered_test {
                    outcome.unlocked = state.locked_tests.keys().cloned().collect();
                    state.locked_tests.clear();
                    state.edited_tests.clear();
                }
            }
            return outcome;
        }

        let (sig_id, sample) = extract_error_signature(error_text)
            .unwrap_or_else(|| ("verify-fail".to_string(), "verification command failed".to_string()));
        let strike_count = apply_error_strike_in_state(state, &sig_id, &sample, now_secs);
        outcome.error_strike_count = strike_count;

        state.zero_progress.turns += 1;
        state.dirty_since_verify = false;
        state.zero_progress.last_sig_id = sig_id.clone();
        state.zero_progress.last_fail_ts = now_secs;
        if state.zero_progress.turns >= 3 {
            state.zero_progress.auto_stopped = true;
        }
        outcome.zero_progress_turns = state.zero_progress.turns;
        outcome.auto_stopped = state.zero_progress.auto_stopped;

        if is_test && red_first {
            let mut candidates: Vec<String> = Vec::new();
            for p in &state.edited_tests {
                if is_test_file_path(Path::new(p)) && !candidates.contains(p) {
                    candidates.push(p.clone());
                }
            }
            for p in &explicit_cmd_tests {
                if !candidates.contains(p) {
                    candidates.push(p.clone());
                }
            }
            for p in &error_tests {
                if !candidates.contains(p) {
                    candidates.push(p.clone());
                }
            }
            let cmd_short: String = cmd.trim().chars().take(160).collect();
            for cp in candidates {
                if state.locked_tests.len() >= MAX_LOCKED_TESTS {
                    break;
                }
                if !state.locked_tests.contains_key(&cp) {
                    state.locked_tests.insert(
                        cp.clone(),
                        LockedTestEntry {
                            locked_at: now_secs,
                            reason: "red_first_test_fail".to_string(),
                            sig_id: sig_id.clone(),
                            cmd: cmd_short.clone(),
                        },
                    );
                    outcome.locked_added.push(cp);
                }
            }
        }

        if state.zero_progress.auto_stopped {
            outcome.advisory = format!(
                "Zero-progress 3-turn limit reached (turns={}): auto-stopped; call fs_undo or restore checkpoints before retrying.",
                state.zero_progress.turns
            );
        } else if strike_count >= 3 {
            outcome.advisory = "Repeated error signature (3x+): consider calling fs_undo to revert to a clean checkpoint and change strategy.".to_string();
        } else if strike_count == 2 {
            outcome.advisory = "Repeated error signature (2x): read definitions and callers instead of guessing.".to_string();
        }
        outcome
    })
    .unwrap_or_default()
}

pub fn record_error_strike(session_id: &str, error_text: &str) -> (usize, String) {
    if session_id.is_empty() {
        return (0, String::new());
    }
    let Some((sig_id, sample)) = extract_error_signature(error_text) else {
        return (0, String::new());
    };
    let now_secs = now_epoch_secs();
    let new_count = update_loop_state(session_id, |state| {
        apply_error_strike_in_state(state, &sig_id, &sample, now_secs)
    })
    .unwrap_or(0);

    let advisory = if new_count >= 3 {
        "Repeated error signature (3x+): consider calling fs_undo to revert to a clean checkpoint and change strategy.".to_string()
    } else if new_count == 2 {
        "Repeated error signature (2x): read definitions and callers instead of guessing.".to_string()
    } else {
        String::new()
    };
    (new_count, advisory)
}

pub fn clear_error_strikes(session_id: &str) {
    if session_id.is_empty() {
        return;
    }
    let path = loop_state_path(session_id);
    if !path.exists() {
        return;
    }
    update_loop_state(session_id, |state| {
        state.error_strikes.clear();
    });
}

pub fn max_error_strike(session_id: &str) -> Option<(usize, String)> {
    if session_id.is_empty() {
        return None;
    }
    let state = read_parsed_loop_state(session_id);
    let mut best_count = 0usize;
    let mut best_sample = String::new();
    for (_, (count, sample, _)) in &state.error_strikes {
        if *count > best_count {
            best_count = *count;
            best_sample = sample.clone();
        }
    }
    if best_count > 0 {
        Some((best_count, best_sample))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_utc_timestamp_formatting() {
        assert_eq!(format_utc_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_utc_ms(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
    }

    #[test]
    fn test_secret_redaction_all_patterns() {
        let input = concat!(
            "curl -H 'Authorization: Bearer my-secret-jwt' ",
            "-H 'x-api-key: sk-",
            "1234567890abcdef' ",
            "--token ghp_",
            "0123456789abcdef ",
            "--pat github_pat_",
            "0123456789abcdef ",
            "eyJ",
            "abcdefghij.",
            "eyJ",
            "klmnopqrst.sig12345 ",
            "api_key=\"supersecret123\" password=hunter2   done"
        );
        let out = redact_text(input, 500);
        assert!(out.contains("Bearer [REDACTED]"));
        assert!(out.contains("sk-[REDACTED]"));
        assert!(out.contains("[REDACTED_TOKEN]"));
        assert!(out.contains("[REDACTED_JWT]"));
        assert!(out.contains("api_key=[REDACTED]"));
        assert!(out.contains("password=[REDACTED]"));
        assert!(!out.contains("my-secret-jwt"));
        assert!(!out.contains("1234567890abcdef"));
        assert!(!out.contains("supersecret123"));
        assert!(!out.contains("hunter2"));
        assert!(!out.contains("   "));
    }

    #[test]
    fn test_redact_truncation_utf8() {
        let long = "😀".repeat(230);
        let out = redact_text(&long, 220);
        assert_eq!(out.chars().count(), 220);
        assert!(out.ends_with("..."));
    }

    #[test]
    fn test_rotation_keeps_last_2000_lines() {
        let tmp_dir = env::temp_dir().join(format!("9router_act_rot_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp_dir);
        let log_path = tmp_dir.join("activity.jsonl");

        let mut big = String::new();
        let pad = "x".repeat(1600);
        for i in 0..3000 {
            big.push_str(&format!("{{\"n\":{},\"pad\":\"{}\"}}\n", i, pad));
        }
        fs::write(&log_path, big).unwrap();
        assert!(fs::metadata(&log_path).unwrap().len() > ROTATE_THRESHOLD_BYTES);

        let entry = JsonValue::obj(vec![("n", JsonValue::int(3000))]);
        write_event_to(&log_path, &entry).unwrap();

        let after = fs::read_to_string(&log_path).unwrap();
        let lines: Vec<&str> = after.lines().collect();
        assert_eq!(lines.len(), 2001);
        assert!(lines[0].contains("\"n\":1000"));
        assert!(lines[2000].contains("\"n\":3000"));

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_extract_error_signature_ignores_separators_and_caps() {
        assert_eq!(extract_error_signature("   \n---\n===\n"), None);
        let raw = "---\n   error[E0308]:   mismatched\ttypes  \n===\n  --> src/lib.rs:1:2\nignored third line";
        let (sig, sample) = extract_error_signature(raw).unwrap();
        assert_eq!(sig.len(), 16);
        assert_eq!(sample, "error[E0308]: mismatched types --> src/lib.rs:1:2");

        let long = "x".repeat(250);
        let (_, capped) = extract_error_signature(&long).unwrap();
        assert_eq!(capped.chars().count(), 200);
    }

    #[test]
    fn test_record_and_clear_error_strikes() {
        let sid = format!("act-err-strike-{}", std::process::id());
        let path = loop_state_path(&sid);
        let _ = fs::remove_file(&path);

        let seed = JsonValue::obj(vec![
            ("window", JsonValue::Array(vec![JsonValue::str_val("fp1")])),
            ("edit_streaks", JsonValue::obj(vec![("a.rs", JsonValue::int(2))])),
            ("error_strikes", JsonValue::Object(Vec::new())),
            ("updated_at", JsonValue::int(1)),
        ]);
        write_loop_state(&path, &seed);

        let err = "error[E0425]: cannot find value `x`\n  --> src/main.rs:5:9";
        let (c1, m1) = record_error_strike(&sid, err);
        assert_eq!(c1, 1);
        assert_eq!(m1, "");
        assert_eq!(max_error_strike(&sid).unwrap().0, 1);

        let (c2, m2) = record_error_strike(&sid, err);
        assert_eq!(c2, 2);
        assert_eq!(
            m2,
            "Repeated error signature (2x): read definitions and callers instead of guessing."
        );

        let (c3, m3) = record_error_strike(&sid, err);
        assert_eq!(c3, 3);
        assert_eq!(
            m3,
            "Repeated error signature (3x+): consider calling fs_undo to revert to a clean checkpoint and change strategy."
        );
        assert_eq!(max_error_strike(&sid).unwrap().0, 3);

        clear_error_strikes(&sid);
        assert_eq!(max_error_strike(&sid), None);

        let after = read_loop_state(&path).unwrap();
        assert_eq!(after.get("window").and_then(|v| v.as_array()).unwrap().len(), 1);
        assert_eq!(
            after
                .get("edit_streaks")
                .and_then(|v| v.get("a.rs"))
                .and_then(|v| v.as_i64()),
            Some(2)
        );

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_error_strikes_capped_at_20() {
        let sid = format!("act-err-cap-{}", std::process::id());
        let path = loop_state_path(&sid);
        let _ = fs::remove_file(&path);

        for i in 0..25 {
            let (c, _) = record_error_strike(&sid, &format!("unique error #{}", i));
            assert_eq!(c, 1);
        }
        let state = read_loop_state(&path).unwrap();
        let count = state
            .get("error_strikes")
            .and_then(|v| v.as_object())
            .map(|o| o.len())
            .unwrap_or(0);
        assert_eq!(count, 20);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_locked_red_first_and_zero_progress_lifecycle() {
        let dir = env::temp_dir().join(format!("9router_act_rf_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("tests")).unwrap();
        let edited_test = dir.join("tests/feature.test.js");
        let error_test = dir.join("tests/other.test.js");
        fs::write(&edited_test, "it('works', () => {});\n").unwrap();
        fs::write(&error_test, "it('other', () => {});\n").unwrap();

        let sid = format!("act-red-first-{}", std::process::id());
        let state_path = loop_state_path(&sid);
        let _ = fs::remove_file(&state_path);

        mark_session_edit(
            &sid,
            &[edited_test.to_string_lossy().into_owned()],
            &dir,
            Some("cp_1"),
        );
        let fail1 = record_verify_outcome(
            &sid,
            "npx vitest run tests/feature.test.js",
            &dir,
            false,
            &format!("FAIL {}:1:2 assertion failed", error_test.display()),
            false,
        );
        assert_eq!(fail1.zero_progress_turns, 1);
        assert!(!fail1.auto_stopped);
        assert_eq!(fail1.locked_added.len(), 2);
        assert!(find_locked_test_hit(&sid, &[edited_test.to_string_lossy().into_owned()], &dir).is_some());
        assert!(find_locked_test_hit(&sid, &[error_test.to_string_lossy().into_owned()], &dir).is_some());

        mark_session_edit(
            &sid,
            &[dir.join("src/impl.js").to_string_lossy().into_owned()],
            &dir,
            Some("cp_2"),
        );
        let fail2 = record_verify_outcome(&sid, "npm test", &dir, false, "FAIL assertion 2", false);
        assert_eq!(fail2.zero_progress_turns, 2);
        assert!(!fail2.auto_stopped);

        mark_session_edit(
            &sid,
            &[dir.join("src/impl.js").to_string_lossy().into_owned()],
            &dir,
            Some("cp_3"),
        );
        let fail3 = record_verify_outcome(&sid, "npm test", &dir, false, "FAIL assertion 3", false);
        assert_eq!(fail3.zero_progress_turns, 3);
        assert!(fail3.auto_stopped);
        assert!(fail3.advisory.contains("Zero-progress 3-turn limit"));

        let cps = consume_zero_progress_rollback_checkpoints(&sid);
        assert_eq!(cps, vec!["cp_1", "cp_2", "cp_3"]);
        assert!(consume_zero_progress_rollback_checkpoints(&sid).is_empty());

        reset_zero_progress_for_user_prompt(&sid);
        let after_reset = read_parsed_loop_state(&sid);
        assert!(!after_reset.zero_progress.auto_stopped);
        assert_eq!(after_reset.zero_progress.turns, 0);

        let pass = record_verify_outcome(&sid, "npm test", &dir, true, "", false);
        assert_eq!(pass.unlocked.len(), 2);
        assert!(find_locked_test_hit(&sid, &[edited_test.to_string_lossy().into_owned()], &dir).is_none());

        let _ = fs::remove_file(&state_path);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_detect_test_weakening_markers() {
        assert_eq!(detect_test_weakening("it.skip('flaky', () => {});"), Some("it.skip"));
        assert_eq!(detect_test_weakening("describe.only('focus', () => {});"), Some("describe.only"));
        assert_eq!(detect_test_weakening("#[ignore]\nfn slow_test() {}"), Some("#[ignore"));
        assert_eq!(detect_test_weakening("@pytest.mark.skip(reason='todo')"), Some(".skip("));
        assert_eq!(detect_test_weakening("it('normal', () => { expect(1).toBe(1); });"), None);

        let removed = added_lines_diff(
            "it.skip('old', () => {});\n",
            "it('old', () => {});\n",
        );
        assert_eq!(detect_test_weakening(&removed), None);
    }
}
