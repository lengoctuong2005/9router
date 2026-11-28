use std::env;
use std::io::{self, ErrorKind, IsTerminal, Read};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use agent_board_hook::http::request_loopback;
use agent_board_hook::json::{self, JsonValue};

const VERSION: &str = "9router-guide-hook 0.1.0";
const MAX_STDIN_BYTES: usize = 2 * 1024 * 1024;
const STDIN_TIMEOUT_MS: u64 = 200;
const HTTP_TIMEOUT_MS: u64 = 350;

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

fn value_as_string(val: Option<&JsonValue>) -> String {
    match val {
        Some(JsonValue::String(s)) => s.clone(),
        Some(JsonValue::Null) | None => String::new(),
        Some(other) => other.to_string_value(),
    }
}

fn get_port() -> u16 {
    env::var("NINEROUTER_PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(20128)
}

fn read_stdin_bounded(max_bytes: usize, timeout_ms: u64) -> Option<String> {
    if io::stdin().is_terminal() {
        return None;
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
    let bytes = rx.recv_timeout(Duration::from_millis(timeout_ms)).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn parse_payload_object(raw: &str) -> Option<JsonValue> {
    if raw.trim().is_empty() {
        return None;
    }
    match json::parse(raw) {
        Ok(v @ JsonValue::Object(_)) => Some(v),
        _ => None,
    }
}

fn build_request_payload(mode: &str, payload: &JsonValue) -> Option<JsonValue> {
    let prompt = value_as_string(payload.get("prompt").or_else(|| payload.get("user_prompt")));
    if mode == "user_prompt" && prompt.trim().chars().count() < 12 {
        return None;
    }

    let cwd = value_as_string(payload.get("cwd"));
    let session_id = value_as_string(payload.get("session_id"));

    if mode == "user_prompt" {
        let mut obj = JsonValue::obj(vec![
            ("action", JsonValue::str_val("route")),
            ("cwd", JsonValue::str_val(truncate_chars(&cwd, 512))),
            ("prompt", JsonValue::str_val(truncate_chars(&prompt, 4000))),
            ("harness", JsonValue::str_val("claude")),
        ]);
        if !session_id.is_empty() {
            obj.set(
                "sessionKey",
                JsonValue::str_val(truncate_chars(&session_id, 128)),
            );
        }
        Some(obj)
    } else {
        let summary = value_as_string(payload.get("summary"));
        Some(JsonValue::obj(vec![
            ("action", JsonValue::str_val("checkpoint.save")),
            ("cwd", JsonValue::str_val(truncate_chars(&cwd, 512))),
            ("summary", JsonValue::str_val(truncate_chars(&summary, 1200))),
            (
                "sessionKey",
                JsonValue::str_val(truncate_chars(&session_id, 128)),
            ),
        ]))
    }
}

fn format_output(mode: &str, resp_body: &str) -> Option<String> {
    let parsed = match json::parse(resp_body) {
        Ok(v @ JsonValue::Object(_)) => v,
        _ => return None,
    };
    let injected = parsed.get("injected").and_then(|v| v.as_str())?;
    if injected.trim().is_empty() {
        return None;
    }
    if mode == "user_prompt" {
        let out = JsonValue::obj(vec![(
            "hookSpecificOutput",
            JsonValue::obj(vec![
                ("hookEventName", JsonValue::str_val("UserPromptSubmit")),
                ("additionalContext", JsonValue::str_val(injected)),
            ]),
        )]);
        Some(out.serialize())
    } else {
        Some(injected.to_string())
    }
}

fn run() {
    let args: Vec<String> = env::args().collect();
    if args.iter().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return;
    }

    let mode = match args.get(1).map(|s| s.as_str()) {
        Some("user_prompt") => "user_prompt",
        Some("pre_compact") => "pre_compact",
        _ => "user_prompt",
    };

    let payload = read_stdin_bounded(MAX_STDIN_BYTES, STDIN_TIMEOUT_MS)
        .and_then(|raw| parse_payload_object(&raw))
        .unwrap_or_else(|| JsonValue::Object(Vec::new()));

    let Some(req_payload) = build_request_payload(mode, &payload) else {
        return;
    };

    let port = get_port();
    let origin = format!("http://127.0.0.1:{}", port);
    let headers = [
        ("Content-Type", "application/json"),
        ("Origin", origin.as_str()),
    ];
    let body = req_payload.serialize();
    if let Ok(resp) = request_loopback(
        "POST",
        "127.0.0.1",
        port,
        "/api/native-guide",
        &headers,
        Some(&body),
        HTTP_TIMEOUT_MS,
        MAX_STDIN_BYTES,
    ) {
        if (200..300).contains(&resp.status) {
            if let Some(out) = format_output(mode, &resp.body) {
                println!("{}", out);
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
    fn test_short_prompt_skipped() {
        let payload = parse_payload_object(r#"{"prompt":"short"}"#).unwrap();
        assert!(build_request_payload("user_prompt", &payload).is_none());

        let ws_only = parse_payload_object(r#"{"prompt":"   hello   "}"#).unwrap();
        assert!(build_request_payload("user_prompt", &ws_only).is_none());
    }

    #[test]
    fn test_user_prompt_and_pre_compact_payloads() {
        let payload = parse_payload_object(
            r#"{"prompt":"implement native guide hook in rust","cwd":"/tmp/app","session_id":"sess-1","summary":"done step 1"}"#,
        )
        .unwrap();

        let up = build_request_payload("user_prompt", &payload).unwrap();
        assert_eq!(up.get("action").and_then(|v| v.as_str()), Some("route"));
        assert_eq!(up.get("harness").and_then(|v| v.as_str()), Some("claude"));
        assert_eq!(up.get("sessionKey").and_then(|v| v.as_str()), Some("sess-1"));

        let pc = build_request_payload("pre_compact", &payload).unwrap();
        assert_eq!(
            pc.get("action").and_then(|v| v.as_str()),
            Some("checkpoint.save")
        );
        assert_eq!(
            pc.get("summary").and_then(|v| v.as_str()),
            Some("done step 1")
        );
        assert_eq!(pc.get("sessionKey").and_then(|v| v.as_str()), Some("sess-1"));
    }

    #[test]
    fn test_format_output_modes() {
        let resp = r#"{"injected":"use 9router_guide"}"#;
        let out_up = format_output("user_prompt", resp).unwrap();
        let parsed = json::parse(&out_up).unwrap();
        let hook_out = parsed.get("hookSpecificOutput").unwrap();
        assert_eq!(
            hook_out.get("hookEventName").and_then(|v| v.as_str()),
            Some("UserPromptSubmit")
        );
        assert_eq!(
            hook_out.get("additionalContext").and_then(|v| v.as_str()),
            Some("use 9router_guide")
        );

        let out_pc = format_output("pre_compact", resp).unwrap();
        assert_eq!(out_pc, "use 9router_guide");

        assert!(format_output("user_prompt", r#"{"injected":"   "}"#).is_none());
        assert!(format_output("user_prompt", "not-json").is_none());
    }
}
