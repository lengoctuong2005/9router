use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::{self, ErrorKind, IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use agent_board_hook::http::request_loopback;
use agent_board_hook::json::{self, JsonValue};

const VERSION: &str = "9router-auto-mode 0.1.0";
const MAX_STDIN_BYTES: usize = 2 * 1024 * 1024;
const STDIN_TIMEOUT_MS: u64 = 200;
const HTTP_TIMEOUT_MS: u64 = 8000;

const VALID_MODES: &[&str] = &["eco", "code", "hardware", "research", "web", "full"];
const HEAVY_PROMPT_DOMAINS: &[&str] = &["hardware", "web", "research", "code"];

const HARDWARE_SINGLE: &[&str] = &[
    "kicad",
    "pcb",
    "schematic",
    "gerber",
    "bom",
    "fpga",
    "verilog",
    "systemverilog",
    "rtl",
    "vhdl",
    "stm32",
    "esp32",
    "firmware",
    "ghidra",
    "radare2",
    "rizin",
    "frida",
    "apktool",
    "jadx",
    "disassemble",
    "decompile",
    "blender",
    "pcbnew",
    "oscilloscope",
];
const HARDWARE_MULTI: &[&[&str]] = &[&["reverse", "engineer"]];

const WEB_SINGLE: &[&str] = &[
    "gmail",
    "email",
    "inbox",
    "gdrive",
    "canva",
    "linkedin",
    "browser",
    "playwright",
    "scrape",
    "chrome-devtools",
    "obscura",
    "facebook",
    "tiktok",
];
const WEB_MULTI: &[&[&str]] = &[&["google", "drive"], &["social", "post"]];

const RESEARCH_SINGLE: &[&str] = &[
    "arxiv",
    "notebooklm",
    "gemini-notebook",
    "obsidian",
    "wikipedia",
    "deepwiki",
    "citation",
    "tavily",
];
const RESEARCH_MULTI: &[&[&str]] = &[&["literature", "review"], &["exa", "search"]];
const RESEARCH_VN: &[&[&str]] = &[
    &["nghiên", "cứu"],
    &["báo", "cáo"],
    &["tổng", "hợp", "tài", "liệu"],
    &["trích", "dẫn"],
];

const CODE_SINGLE: &[&str] = &[
    "code",
    "bug",
    "fix",
    "refactor",
    "build",
    "test",
    "vitest",
    "pytest",
    "eslint",
    "git",
    "github",
    "commit",
    "deploy",
    "docker",
    "api",
    "endpoint",
    "server",
    "database",
    "sqlite",
    "postgres",
    "next.js",
    "react",
    "typescript",
    "python",
    "rust",
    "golang",
    "cmake",
];
const CODE_MULTI: &[&[&str]] = &[&["pull", "request"]];
const CODE_VN: &[&[&str]] = &[
    &["sửa", "lỗi"],
    &["triển", "khai"],
    &["viết", "code"],
];

const ECO_MULTI: &[&[&str]] = &[&["eco", "mode"], &["minimal", "mode"]];
const ECO_VN: &[&[&str]] = &[&["siết", "token"], &["tiết", "kiệm", "token"]];

const WORKSPACE_HARDWARE_EXTS: &[&str] = &[
    ".kicad_pro",
    ".kicad_pcb",
    ".kicad_sch",
    ".v",
    ".sv",
    ".vhd",
    ".blend",
    ".apk",
    ".elf",
];
const WORKSPACE_RESEARCH_EXTS: &[&str] = &[".bib", ".tex"];
const WORKSPACE_CODE_MARKERS: &[&str] = &[
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    "CMakeLists.txt",
    "pom.xml",
    ".git",
    "src",
];

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn match_phrase(text_chars: &[char], parts: &[&str], word_boundary: bool) -> bool {
    if parts.is_empty() || text_chars.is_empty() {
        return false;
    }
    let part_chars: Vec<Vec<char>> = parts.iter().map(|p| p.chars().collect()).collect();
    for i in 0..text_chars.len() {
        if word_boundary && i > 0 && is_word_char(text_chars[i - 1]) {
            continue;
        }
        let mut pos = i;
        let mut matched = true;
        for (idx, p) in part_chars.iter().enumerate() {
            if idx > 0 {
                while pos < text_chars.len() && text_chars[pos].is_whitespace() {
                    pos += 1;
                }
            }
            if pos + p.len() > text_chars.len() {
                matched = false;
                break;
            }
            if &text_chars[pos..pos + p.len()] != p.as_slice() {
                matched = false;
                break;
            }
            pos += p.len();
        }
        if matched {
            if word_boundary && pos < text_chars.len() && is_word_char(text_chars[pos]) {
                continue;
            }
            return true;
        }
    }
    false
}

fn matches_domain(text_chars: &[char], domain: &str) -> bool {
    match domain {
        "hardware" => {
            HARDWARE_SINGLE
                .iter()
                .any(|w| match_phrase(text_chars, &[w], true))
                || HARDWARE_MULTI
                    .iter()
                    .any(|p| match_phrase(text_chars, p, true))
        }
        "web" => {
            WEB_SINGLE
                .iter()
                .any(|w| match_phrase(text_chars, &[w], true))
                || WEB_MULTI.iter().any(|p| match_phrase(text_chars, p, true))
        }
        "research" => {
            RESEARCH_SINGLE
                .iter()
                .any(|w| match_phrase(text_chars, &[w], true))
                || RESEARCH_MULTI
                    .iter()
                    .any(|p| match_phrase(text_chars, p, true))
                || RESEARCH_VN
                    .iter()
                    .any(|p| match_phrase(text_chars, p, false))
        }
        "code" => {
            CODE_SINGLE
                .iter()
                .any(|w| match_phrase(text_chars, &[w], true))
                || CODE_MULTI
                    .iter()
                    .any(|p| match_phrase(text_chars, p, true))
                || CODE_VN.iter().any(|p| match_phrase(text_chars, p, false))
        }
        "eco" => {
            ECO_MULTI.iter().any(|p| match_phrase(text_chars, p, true))
                || ECO_VN.iter().any(|p| match_phrase(text_chars, p, false))
        }
        _ => false,
    }
}

fn get_state_path() -> PathBuf {
    if let Ok(custom) = env::var("NATIVE_CONTROL_STATE_PATH") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = env::var("NATIVE_CONTROL_HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            env::var("NATIVE_PERMISSIONS_HOME")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            env::var("HOME")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "/tmp".to_string());
    PathBuf::from(home)
        .join(".9router")
        .join("control-state.json")
}

fn read_state(path: &Path) -> JsonValue {
    let Ok(raw) = fs::read_to_string(path) else {
        return JsonValue::Object(Vec::new());
    };
    match json::parse(&raw) {
        Ok(v @ JsonValue::Object(_)) => v,
        _ => JsonValue::Object(Vec::new()),
    }
}

fn read_stdin_payload() -> JsonValue {
    if io::stdin().is_terminal() {
        return JsonValue::Object(Vec::new());
    }
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        while out.len() < MAX_STDIN_BYTES {
            let max_read = (MAX_STDIN_BYTES - out.len()).min(buf.len());
            match stdin.read(&mut buf[..max_read]) {
                Ok(0) => break,
                Ok(n) => out.extend_from_slice(&buf[..n]),
                Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(out);
    });
    let Ok(bytes) = rx.recv_timeout(Duration::from_millis(STDIN_TIMEOUT_MS)) else {
        return JsonValue::Object(Vec::new());
    };
    let raw = String::from_utf8_lossy(&bytes);
    if raw.trim().is_empty() {
        return JsonValue::Object(Vec::new());
    }
    match json::parse(&raw) {
        Ok(v @ JsonValue::Object(_)) => v,
        _ => JsonValue::Object(Vec::new()),
    }
}

fn scan_workspace_domains(cwd: &str) -> HashSet<&'static str> {
    let mut domains = HashSet::new();
    if cwd.is_empty() {
        return domains;
    }
    let p = Path::new(cwd);
    if !p.is_absolute() || !p.is_dir() {
        return domains;
    }
    let Ok(entries) = fs::read_dir(p) else {
        return domains;
    };
    for entry in entries.take(200).flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if name == "platformio.ini" || WORKSPACE_HARDWARE_EXTS.iter().any(|ext| lower.ends_with(ext)) {
            domains.insert("hardware");
        }
        if name == ".obsidian" || WORKSPACE_RESEARCH_EXTS.iter().any(|ext| lower.ends_with(ext)) {
            domains.insert("research");
        }
        if WORKSPACE_CODE_MARKERS.contains(&name.as_str()) {
            domains.insert("code");
        }
    }
    domains
}

fn classify_local(cwd: &str, prompt: &str, trigger: &str, active_mode: Option<&str>) -> String {
    let text_chars: Vec<char> = prompt.to_lowercase().chars().collect();
    let prompt_domains: Vec<&str> = HEAVY_PROMPT_DOMAINS
        .iter()
        .copied()
        .filter(|d| matches_domain(&text_chars, d))
        .collect();
    let eco_match = prompt_domains.is_empty() && matches_domain(&text_chars, "eco");
    let workspace_domains = scan_workspace_domains(cwd);

    if prompt_domains.len() >= 2 {
        return "full".to_string();
    }
    if prompt_domains.len() == 1 {
        return prompt_domains[0].to_string();
    }
    if eco_match {
        return "eco".to_string();
    }
    if trigger == "prompt" {
        if let Some(m) = active_mode {
            if VALID_MODES.contains(&m) {
                return m.to_string();
            }
        }
    }
    if workspace_domains.contains("hardware") {
        return "hardware".to_string();
    }
    if workspace_domains.contains("research") {
        return "research".to_string();
    }
    if workspace_domains.contains("code") {
        return "code".to_string();
    }
    "eco".to_string()
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = m as i64;
    let d = d as i64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn parse_iso8601_utc_secs(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ') {
        return None;
    }
    if bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }

    let mut rest = &s[19..];
    let mut frac = 0.0_f64;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits_len > 0 {
            let frac_str = format!("0.{}", &after_dot[..digits_len]);
            frac = frac_str.parse::<f64>().unwrap_or(0.0);
        }
        rest = &after_dot[digits_len..];
    }

    let tz_offset_secs: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else if let Some(sign) = rest.as_bytes().first().copied().filter(|&b| b == b'+' || b == b'-') {
        let tz = &rest[1..];
        let (hh_str, mm_str) = if let Some((h, m)) = tz.split_once(':') {
            (h, m)
        } else if tz.len() == 4 {
            (&tz[..2], &tz[2..4])
        } else if tz.len() == 2 {
            (tz, "0")
        } else {
            return None;
        };
        let hh: i64 = hh_str.parse().ok()?;
        let mm: i64 = mm_str.parse().ok()?;
        let abs_secs = hh * 3600 + mm * 60;
        if sign == b'-' {
            -abs_secs
        } else {
            abs_secs
        }
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86400 + hour * 3600 + minute * 60 + second - tz_offset_secs;
    Some(secs as f64 + frac)
}

fn is_within_cooldown_at(state: &JsonValue, trigger: &str, now_secs: f64) -> bool {
    if trigger != "prompt" {
        return false;
    }
    let Some(updated_at) = state.get("updatedAt").and_then(|v| v.as_str()) else {
        return false;
    };
    if updated_at.is_empty() {
        return false;
    }
    let min_interval = match state.get("minSwitchIntervalSec") {
        Some(v) => v.as_f64().unwrap_or(20.0),
        None => 20.0,
    };
    if min_interval <= 0.0 {
        return false;
    }
    let Some(ts_secs) = parse_iso8601_utc_secs(updated_at) else {
        return false;
    };
    (now_secs - ts_secs) < min_interval
}

fn is_within_cooldown(state: &JsonValue, trigger: &str) -> bool {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    is_within_cooldown_at(state, trigger, now_secs)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let cut = s
        .char_indices()
        .nth(max_chars)
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    s[..cut].to_string()
}

fn get_port() -> u16 {
    env::var("NINEROUTER_PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(20128)
}

fn format_switch_line(resp_body: &str, fallback_mode: &str) -> Option<String> {
    if resp_body.trim().is_empty() {
        return None;
    }
    let parsed = match json::parse(resp_body) {
        Ok(v @ JsonValue::Object(_)) => v,
        _ => return None,
    };
    let action_result = parsed.get("actionResult")?;
    if !matches!(action_result, JsonValue::Object(_)) {
        return None;
    }
    if action_result.get("applied").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let detection = action_result.get("detection");
    let mode = detection
        .and_then(|d| d.get("recommendedMode"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            parsed
                .get("activeMode")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(fallback_mode);
    let reason = detection
        .and_then(|d| d.get("reason"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("auto-detected");
    Some(format!("[9ROUTER AUTO-MODE] Switched to {}: {}", mode, reason))
}

fn run() {
    let args: Vec<String> = env::args().collect();
    if args.iter().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return;
    }

    let trigger = if args.get(1).map(|s| s.as_str()) == Some("session") {
        "session"
    } else {
        "prompt"
    };

    let payload = read_stdin_payload();
    let cwd = match payload.get("cwd").and_then(|v| v.as_str()) {
        Some(raw) if !raw.trim().is_empty() && !raw.contains('\0') => raw.trim().to_string(),
        _ => env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
    };
    let prompt = payload
        .get("prompt")
        .and_then(|v| v.as_str())
        .or_else(|| payload.get("user_prompt").and_then(|v| v.as_str()))
        .unwrap_or("");

    let state = read_state(&get_state_path());
    if state.get("autoSwitchEnabled").and_then(|v| v.as_bool()) == Some(false)
        || state.get("modeLocked").and_then(|v| v.as_bool()) == Some(true)
    {
        return;
    }

    let active_mode = state.get("activeMode").and_then(|v| v.as_str());
    let recommended = classify_local(&cwd, prompt, trigger, active_mode);
    if let Some(am) = active_mode {
        if recommended == am && VALID_MODES.contains(&am) {
            return;
        }
    }

    if is_within_cooldown(&state, trigger) {
        return;
    }

    let req_body = JsonValue::obj(vec![
        ("action", JsonValue::str_val("auto.detect")),
        ("cwd", JsonValue::str_val(truncate_chars(&cwd, 512))),
        ("prompt", JsonValue::str_val(truncate_chars(prompt, 2000))),
        ("trigger", JsonValue::str_val(trigger)),
        ("apply", JsonValue::Bool(true)),
    ])
    .serialize();

    let port = get_port();
    let origin = format!("http://127.0.0.1:{}", port);
    let headers = [
        ("Accept", "application/json"),
        ("Content-Type", "application/json"),
        ("Origin", origin.as_str()),
    ];

    if let Ok(resp) = request_loopback(
        "POST",
        "127.0.0.1",
        port,
        "/api/native-control",
        &headers,
        Some(&req_body),
        HTTP_TIMEOUT_MS,
        MAX_STDIN_BYTES,
    ) {
        if (200..300).contains(&resp.status) {
            if let Some(line) = format_switch_line(&resp.body, &recommended) {
                println!("{}", line);
            }
        }
    }
}

fn main() {
    let _ = std::panic::catch_unwind(run);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_domain_keyword_matching_and_boundaries() {
        assert_eq!(
            classify_local("", "fix the rust api bug", "prompt", None),
            "code"
        );
        assert_eq!(
            classify_local("", "unicode barcode", "prompt", Some("eco")),
            "eco"
        );
        assert_eq!(
            classify_local("", "KiCad PCB schematic", "prompt", None),
            "hardware"
        );
        assert_eq!(
            classify_local("", "nghiên cứu arxiv citation", "prompt", None),
            "research"
        );
        assert_eq!(
            classify_local("", "deploy rust server and inspect kicad pcb", "prompt", None),
            "full"
        );
        assert_eq!(
            classify_local("", "tiết kiệm token giúp tôi", "prompt", Some("code")),
            "eco"
        );
        assert_eq!(
            classify_local("", "sửa lỗi này", "prompt", Some("eco")),
            "code"
        );
    }

    #[test]
    fn test_workspace_scanning() {
        let tmp = env::temp_dir().join(format!("9router_auto_mode_ws_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        fs::write(tmp.join("Cargo.toml"), "[package]\n").unwrap();
        let cwd = tmp.to_string_lossy().into_owned();
        assert_eq!(classify_local(&cwd, "hello", "session", None), "code");

        fs::write(tmp.join("board.kicad_pcb"), "").unwrap();
        assert_eq!(classify_local(&cwd, "hello", "session", None), "hardware");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_iso8601_cooldown() {
        let ts = "2026-11-28T10:00:00Z";
        let base = parse_iso8601_utc_secs(ts).unwrap();
        let tz_ts = parse_iso8601_utc_secs("2026-11-28T17:00:00+07:00").unwrap();
        assert!((base - tz_ts).abs() < 0.001);

        let state = json::parse(r#"{"updatedAt":"2026-11-28T10:00:00Z","minSwitchIntervalSec":20}"#).unwrap();
        assert!(is_within_cooldown_at(&state, "prompt", base + 5.0));
        assert!(!is_within_cooldown_at(&state, "prompt", base + 25.0));
        assert!(!is_within_cooldown_at(&state, "session", base + 5.0));
    }

    #[test]
    fn test_format_switch_line() {
        let body = r#"{"activeMode":"code","actionResult":{"applied":true,"detection":{"recommendedMode":"hardware","reason":"kicad matched"}}}"#;
        assert_eq!(
            format_switch_line(body, "eco").as_deref(),
            Some("[9ROUTER AUTO-MODE] Switched to hardware: kicad matched")
        );
        let not_applied = r#"{"actionResult":{"applied":false}}"#;
        assert!(format_switch_line(not_applied, "eco").is_none());
    }
}
