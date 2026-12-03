use std::env;
use std::fs;
use std::io::{self, ErrorKind, IsTerminal, Read};
use std::path::PathBuf;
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

enum AuthToken {
    Cli(String),
    Bearer(String),
}

fn read_auth_token_with(
    cli_token: Option<&str>,
    data_dir: Option<&str>,
    home_dir: Option<&str>,
    api_key: Option<&str>,
) -> Option<AuthToken> {
    if let Some(tok) = cli_token {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(AuthToken::Cli(t.to_string()));
        }
    }
    if let Some(data_dir) = data_dir {
        let d = data_dir.trim();
        if !d.is_empty() {
            let path = PathBuf::from(d).join(".cli-token");
            if let Ok(raw) = fs::read_to_string(path) {
                let t = raw.trim();
                if !t.is_empty() {
                    return Some(AuthToken::Cli(t.to_string()));
                }
            }
        }
    }
    if let Some(home) = home_dir {
        let path = PathBuf::from(home).join(".9router").join(".cli-token");
        if let Ok(raw) = fs::read_to_string(path) {
            let t = raw.trim();
            if !t.is_empty() {
                return Some(AuthToken::Cli(t.to_string()));
            }
        }
    }
    if let Some(key) = api_key {
        let k = key.trim();
        if !k.is_empty() {
            return Some(AuthToken::Bearer(k.to_string()));
        }
    }
    None
}

fn read_auth_token() -> Option<AuthToken> {
    read_auth_token_with(
        env::var("NINEROUTER_CLI_TOKEN").ok().as_deref(),
        env::var("DATA_DIR").ok().as_deref(),
        env::var("HOME").ok().as_deref(),
        env::var("NINEROUTER_API_KEY").ok().as_deref(),
    )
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
    let cwd = value_as_string(payload.get("cwd"));
    let session_id = value_as_string(
        payload
            .get("session_id")
            .or_else(|| payload.get("sessionKey")),
    );
    let hook_event = value_as_string(
        payload
            .get("hook_event_name")
            .or_else(|| payload.get("hookEventName")),
    );

    let trimmed_prompt = prompt.trim_start();
    if mode == "btw" || (mode == "user_prompt" && trimmed_prompt.starts_with("/btw ")) {
        let btw_prompt = trimmed_prompt.strip_prefix("/btw ").unwrap_or(trimmed_prompt).trim();
        if btw_prompt.is_empty() {
            return None;
        }
        let mut obj = JsonValue::obj(vec![
            ("action", JsonValue::str_val("btw")),
            ("cwd", JsonValue::str_val(truncate_chars(&cwd, 512))),
            ("prompt", JsonValue::str_val(truncate_chars(btw_prompt, 4000))),
            ("harness", JsonValue::str_val("claude")),
        ]);
        if !session_id.is_empty() {
            obj.set(
                "sessionKey",
                JsonValue::str_val(truncate_chars(&session_id, 128)),
            );
        }
        return Some(obj);
    }

    let goal = value_as_string(payload.get("goal"));
    let summary = value_as_string(payload.get("summary"));
    let is_handoff = mode == "handoff"
        || hook_event.eq_ignore_ascii_case("handoff")
        || (hook_event.eq_ignore_ascii_case("PreCompact") && !goal.trim().is_empty());

    if is_handoff {
        let effective_goal = if !goal.trim().is_empty() {
            goal.trim()
        } else if !summary.trim().is_empty() {
            summary.trim()
        } else {
            prompt.trim()
        };
        if session_id.trim().is_empty() || effective_goal.is_empty() {
            return None;
        }
        return Some(JsonValue::obj(vec![
            ("action", JsonValue::str_val("handoff.build")),
            (
                "sessionKey",
                JsonValue::str_val(truncate_chars(session_id.trim(), 128)),
            ),
            (
                "goal",
                JsonValue::str_val(truncate_chars(effective_goal, 2000)),
            ),
            ("cwd", JsonValue::str_val(truncate_chars(&cwd, 512))),
        ]));
    }

    if mode == "user_prompt" {
        if prompt.trim().chars().count() < 12 {
            return None;
        }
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
    let injected = parsed
        .get("injected")
        .or_else(|| parsed.get("handoff"))
        .or_else(|| parsed.get("draftPrompt"))
        .or_else(|| parsed.get("draft"))
        .and_then(|v| v.as_str())?;
    if injected.trim().is_empty() {
        return None;
    }
    if mode == "user_prompt" || mode == "btw" {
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
        Some("btw") => "btw",
        Some("handoff") | Some("handoff.build") => "handoff",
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
    let mut headers: Vec<(&str, String)> = vec![
        ("Content-Type", "application/json".to_string()),
        ("Origin", origin),
    ];
    match read_auth_token() {
        Some(AuthToken::Cli(tok)) => headers.push(("x-9r-cli-token", tok)),
        Some(AuthToken::Bearer(key)) => headers.push(("Authorization", format!("Bearer {}", key))),
        None => {}
    }
    let header_refs: Vec<(&str, &str)> = headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let body = req_payload.serialize();
    if let Ok(resp) = request_loopback(
        "POST",
        "127.0.0.1",
        port,
        "/api/native-guide",
        &header_refs,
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

        let out_handoff = format_output("handoff", r#"{"draftPrompt":"handoff prompt body"}"#).unwrap();
        assert_eq!(out_handoff, "handoff prompt body");

        assert!(format_output("user_prompt", r#"{"injected":"   "}"#).is_none());
        assert!(format_output("user_prompt", "not-json").is_none());
    }

    #[test]
    fn test_btw_and_handoff_payloads_and_auth_token() {
        let btw_payload = parse_payload_object(
            r#"{"prompt":"/btw explain route","cwd":"/tmp/app","session_id":"sess-2"}"#,
        )
        .unwrap();
        let btw_req = build_request_payload("user_prompt", &btw_payload).unwrap();
        assert_eq!(btw_req.get("action").and_then(|v| v.as_str()), Some("btw"));
        assert_eq!(
            btw_req.get("prompt").and_then(|v| v.as_str()),
            Some("explain route")
        );

        let handoff_payload = parse_payload_object(
            r#"{"hook_event_name":"PreCompact","goal":"finish release","cwd":"/tmp/app","session_id":"sess-2"}"#,
        )
        .unwrap();
        let handoff_req = build_request_payload("pre_compact", &handoff_payload).unwrap();
        assert_eq!(
            handoff_req.get("action").and_then(|v| v.as_str()),
            Some("handoff.build")
        );
        assert_eq!(
            handoff_req.get("goal").and_then(|v| v.as_str()),
            Some("finish release")
        );
        assert_eq!(
            handoff_req.get("sessionKey").and_then(|v| v.as_str()),
            Some("sess-2")
        );

        match read_auth_token_with(Some("cli-secret-123"), None, None, None) {
            Some(AuthToken::Cli(t)) => assert_eq!(t, "cli-secret-123"),
            _ => panic!("expected CLI token"),
        }
        match read_auth_token_with(None, None, None, Some("api-key-456")) {
            Some(AuthToken::Bearer(k)) => assert_eq!(k, "api-key-456"),
            _ => panic!("expected Bearer token"),
        }
    }
}
