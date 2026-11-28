use std::env;
use std::fs::{self, File};
use std::io::{self, ErrorKind, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use agent_board_hook::json::{self, JsonValue};

const VERSION: &str = "9router-post-verifier 0.1.0";
const MAX_STDIN_BYTES: usize = 4 * 1024 * 1024;
const STDIN_TIMEOUT_MS: u64 = 50;
const MAX_SCAN_BYTES: usize = 100_000;

fn read_stdin_raw(max_bytes: usize, timeout_ms: u64) -> Vec<u8> {
    if io::stdin().is_terminal() {
        return Vec::new();
    }
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        while out.len() < max_bytes {
            let max_read = (max_bytes - out.len()).min(buf.len());
            match stdin.read(&mut buf[..max_read]) {
                Ok(0) => break,
                Ok(n) => out.extend_from_slice(&buf[..n]),
                Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(out);
    });
    rx.recv_timeout(Duration::from_millis(timeout_ms))
        .unwrap_or_default()
}

fn first_non_empty_str(obj: Option<&JsonValue>, keys: &[&str]) -> Option<String> {
    let val = obj?;
    for &k in keys {
        if let Some(s) = val.get(k).and_then(|v| v.as_str()) {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn extract_file_path(payload: &JsonValue, cli_arg: Option<&str>) -> Option<String> {
    let keys = ["Path", "file_path", "TargetFile", "path", "notebook_path"];
    let tool_args = payload.get("toolCall").and_then(|tc| tc.get("args"));
    if let Some(p) = first_non_empty_str(tool_args, &keys) {
        return Some(p);
    }
    if let Some(p) = first_non_empty_str(payload.get("tool_input"), &keys) {
        return Some(p);
    }
    if let Some(p) = first_non_empty_str(Some(payload), &keys) {
        return Some(p);
    }
    cli_arg.filter(|s| !s.is_empty()).map(|s| s.to_string())
}

fn has_lone_utf16_surrogate(bytes: &[u8]) -> bool {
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

fn is_ghp_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_akia_char(b: u8) -> bool {
    b.is_ascii_uppercase() || b.is_ascii_digit()
}

fn is_jwt_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'='
}

fn scan_secret_label(text: &str) -> Option<&'static str> {
    let bytes = text.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i..].starts_with(b"ghp_") && i + 40 <= bytes.len() {
            if bytes[i + 4..i + 40].iter().all(|&b| is_ghp_char(b)) {
                return Some("GitHub Personal Access Token");
            }
        }
        if bytes[i..].starts_with(b"AKIA") && i + 20 <= bytes.len() {
            if bytes[i + 4..i + 20].iter().all(|&b| is_akia_char(b)) {
                return Some("AWS Access Key ID");
            }
        }
        if bytes[i..].starts_with(b"Bearer") {
            let mut j = i + 6;
            if j < bytes.len() && bytes[j].is_ascii_whitespace() {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if bytes[j..].starts_with(b"eyJ") {
                    let mut k = j + 3;
                    while k < bytes.len() && is_jwt_char(bytes[k]) {
                        k += 1;
                    }
                    if k < bytes.len() && bytes[k] == b'.' {
                        let p2_start = k + 1;
                        let mut m = p2_start;
                        while m < bytes.len() && is_jwt_char(bytes[m]) {
                            m += 1;
                        }
                        if m > p2_start {
                            return Some("JWT Bearer Token");
                        }
                    }
                }
            }
        }
        if bytes[i..].starts_with(b"-----BEGIN") {
            let mut j = i + 10;
            if j < bytes.len() && bytes[j].is_ascii_whitespace() {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if bytes[j..].starts_with(b"RSA") {
                    let mut k = j + 3;
                    if k < bytes.len() && bytes[k].is_ascii_whitespace() {
                        while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                            k += 1;
                        }
                        j = k;
                    }
                }
                if bytes[j..].starts_with(b"PRIVATE") {
                    let mut k = j + 7;
                    if k < bytes.len() && bytes[k].is_ascii_whitespace() {
                        while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                            k += 1;
                        }
                        if bytes[k..].starts_with(b"KEY-----") {
                            return Some("Private Cryptographic Key");
                        }
                    }
                }
            }
        }
    }
    None
}

fn read_first_bytes(path: &Path, limit: usize) -> Option<Vec<u8>> {
    let mut file = File::open(path).ok()?;
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    while out.len() < limit {
        let max_read = (limit - out.len()).min(buf.len());
        match file.read(&mut buf[..max_read]) {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&buf[..n]),
            Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    Some(out)
}

fn verify_fast_path(path: &Path) -> (Option<String>, Option<String>, Option<String>) {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());

    let mut json_err = None;
    if ext.as_deref() == Some("json") {
        if let Ok(raw) = fs::read_to_string(path) {
            if json::parse(&raw).is_err() {
                json_err = Some(
                    "\n[JSON FORMAT ERROR]:\nInvalid JSON syntax\nFix malformed JSON syntax immediately before proceeding.\n\n"
                        .to_string(),
                );
            }
        }
    }

    let mut enc_err = None;
    let mut sec_err = None;
    if let Some(bytes) = read_first_bytes(path, MAX_SCAN_BYTES) {
        if has_lone_utf16_surrogate(&bytes) {
            enc_err = Some(
                "\n[ENCODING ALERT]: Detected lone UTF-16 surrogate character.\n\n".to_string(),
            );
        }
        let text = String::from_utf8_lossy(&bytes);
        if let Some(label) = scan_secret_label(&text) {
            sec_err = Some(format!(
                "\n[SECURITY ALERT]:\nDetected possible {}. Remove hardcoded secrets before commit.\n\n",
                label
            ));
        }
    }

    (json_err, enc_err, sec_err)
}

fn delegate_python(raw_stdin: &[u8], cli_arg: Option<&str>) -> bool {
    let home = env::var("HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/tmp".to_string());
    let script = PathBuf::from(home)
        .join(".gemini")
        .join("scripts")
        .join("hook_post_tool_verifier.py");
    if !script.is_file() {
        return false;
    }

    let mut cmd = Command::new("python3");
    cmd.arg("-I").arg(&script);
    if let Some(arg) = cli_arg {
        cmd.arg(arg);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(raw_stdin);
    }
    let _ = child.wait();
    true
}

fn run() {
    let args: Vec<String> = env::args().collect();
    if args.iter().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return;
    }

    let raw_stdin = read_stdin_raw(MAX_STDIN_BYTES, STDIN_TIMEOUT_MS);
    let payload = if raw_stdin.is_empty() {
        JsonValue::Object(Vec::new())
    } else {
        let text = String::from_utf8_lossy(&raw_stdin);
        if text.trim().is_empty() {
            JsonValue::Object(Vec::new())
        } else {
            match json::parse(&text) {
                Ok(v @ JsonValue::Object(_)) => v,
                _ => JsonValue::Object(Vec::new()),
            }
        }
    };

    let cli_arg = args.get(1).map(|s| s.as_str());
    let Some(file_path) = extract_file_path(&payload, cli_arg) else {
        return;
    };
    let path = Path::new(&file_path);
    if !path.exists() || !path.is_file() {
        return;
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    let filename = path.file_name().and_then(|n| n.to_str()).unwrap_or("");

    if ext.as_deref() == Some("py") || filename == "SKILL.md" || filename == "FAVORITES.md" {
        if delegate_python(&raw_stdin, cli_arg) {
            return;
        }
    }

    let (json_err, enc_err, sec_err) = verify_fast_path(path);
    if let Some(msg) = json_err {
        eprint!("{}", msg);
    }
    if let Some(msg) = enc_err {
        eprint!("{}", msg);
    }
    if let Some(msg) = sec_err {
        eprint!("{}", msg);
    }
}

fn main() {
    let _ = std::panic::catch_unwind(run);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_file_path_variants() {
        let p1 = json::parse(r#"{"tool_input":{"file_path":"/tmp/a.json"}}"#).unwrap();
        assert_eq!(extract_file_path(&p1, None).as_deref(), Some("/tmp/a.json"));

        let p2 = json::parse(r#"{"toolCall":{"args":{"TargetFile":"/tmp/b.py"}}}"#).unwrap();
        assert_eq!(extract_file_path(&p2, None).as_deref(), Some("/tmp/b.py"));

        let p3 = json::parse(r#"{"notebook_path":"/tmp/c.ipynb"}"#).unwrap();
        assert_eq!(
            extract_file_path(&p3, None).as_deref(),
            Some("/tmp/c.ipynb")
        );

        let empty = JsonValue::Object(Vec::new());
        assert_eq!(
            extract_file_path(&empty, Some("/tmp/d.txt")).as_deref(),
            Some("/tmp/d.txt")
        );
    }

    #[test]
    fn test_json_validation_and_surrogates() {
        let tmp = env::temp_dir().join(format!("9router_pv_json_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let bad_json = tmp.join("bad.json");
        fs::write(&bad_json, r#"{"x": NaN}"#).unwrap();
        let (j_err, _, _) = verify_fast_path(&bad_json);
        assert!(j_err.unwrap().contains("[JSON FORMAT ERROR]"));

        let surr = tmp.join("surr.txt");
        fs::write(&surr, b"hello \\uD800 world").unwrap();
        let (_, e_err, _) = verify_fast_path(&surr);
        assert!(e_err.unwrap().contains("[ENCODING ALERT]"));

        let paired = tmp.join("paired.txt");
        fs::write(&paired, b"hello \\uD83D\\uDE00 world").unwrap();
        let (_, e_ok, _) = verify_fast_path(&paired);
        assert!(e_ok.is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_secret_patterns() {
        let fake_ghp = concat!("gh", "p_1234567890abcdef1234567890abcdef1234");
        assert_eq!(
            scan_secret_label(fake_ghp),
            Some("GitHub Personal Access Token")
        );

        let fake_aws = concat!("AK", "IA", "IOSFODNN7EXAMPLE");
        assert_eq!(scan_secret_label(fake_aws), Some("AWS Access Key ID"));

        let fake_jwt = concat!("Bearer ", "eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxIn0");
        assert_eq!(scan_secret_label(fake_jwt), Some("JWT Bearer Token"));

        let fake_pem = concat!("-----BEGIN ", "RSA ", "PRIVATE ", "KEY-----");
        assert_eq!(
            scan_secret_label(fake_pem),
            Some("Private Cryptographic Key")
        );

        assert_eq!(scan_secret_label("normal code without secrets"), None);
    }
}
