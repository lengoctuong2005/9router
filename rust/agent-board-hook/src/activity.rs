use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::json::JsonValue;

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
        if bytes[i..].starts_with(b"sk-") {
            let mut j = i + 3;
            while j < bytes.len() && is_token_char(bytes[j], true, true) {
                j += 1;
            }
            if j - (i + 3) >= 8 {
                out.push_str("sk-[REDACTED]");
                i = j;
                continue;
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
        if bytes[i..].starts_with(b"ghp_") {
            let mut j = i + 4;
            while j < bytes.len() && is_token_char(bytes[j], false, false) {
                j += 1;
            }
            if j - (i + 4) >= 10 {
                out.push_str("[REDACTED_TOKEN]");
                i = j;
                continue;
            }
        } else if bytes[i..].starts_with(b"github_pat_") {
            let mut j = i + 11;
            while j < bytes.len() && is_token_char(bytes[j], true, false) {
                j += 1;
            }
            if j - (i + 11) >= 10 {
                out.push_str("[REDACTED_TOKEN]");
                i = j;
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
            if p1 - i >= 13 && p1 < bytes.len() && bytes[p1] == b'.' {
                let s2 = p1 + 1;
                let mut p2 = s2;
                while p2 < bytes.len() && is_token_char(bytes[p2], true, true) {
                    p2 += 1;
                }
                if p2 - s2 >= 10 && p2 < bytes.len() && bytes[p2] == b'.' {
                    let s3 = p2 + 1;
                    let mut p3 = s3;
                    while p3 < bytes.len() && is_token_char(bytes[p3], true, true) {
                        p3 += 1;
                    }
                    if p3 - s3 >= 5 {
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
        b"api_key",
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
        let prev_is_word = i > 0 && is_word_byte(bytes[i - 1]);
        let mut matched_len = 0;
        if !prev_is_word {
            for &kw in KEYS {
                if i + kw.len() < bytes.len()
                    && bytes[i..i + kw.len()].eq_ignore_ascii_case(kw)
                    && !is_word_byte(bytes[i + kw.len()])
                {
                    matched_len = kw.len();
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
                    out.push_str(&input[i..i + matched_len]);
                    out.push_str("=[REDACTED]");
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
        .mode(0o600)
        .open(path)?;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    file.write_all(line.as_bytes())?;
    Ok(())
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
}
