use std::env;
use std::io::{self, IsTerminal, Read};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use agent_board_hook::activity::{redact_text, utc_now_iso, write_activity_entry, DETAIL_LIMIT};
use agent_board_hook::json::{self, JsonValue};

const VERSION: &str = "9router-activity-hook 0.1.0";

fn is_cmd_tool(name: &str) -> bool {
    matches!(name, "Bash" | "run_command" | "run_shell_command")
}

fn is_edit_tool(name: &str) -> bool {
    matches!(
        name,
        "Edit"
            | "MultiEdit"
            | "Write"
            | "NotebookEdit"
            | "edit_file"
            | "write_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "write_to_file"
    )
}

fn is_error_response(payload: &JsonValue) -> bool {
    if payload.get("error").is_some_and(|v| v.is_truthy_str()) {
        return true;
    }
    let resp = payload
        .get("tool_response")
        .filter(|v| matches!(v, JsonValue::Object(o) if !o.is_empty()))
        .or_else(|| payload.get("tool_output"));
    if let Some(r @ JsonValue::Object(_)) = resp {
        if r.get("is_error").and_then(|v| v.as_bool()) == Some(true)
            || r.get("isError").and_then(|v| v.as_bool()) == Some(true)
        {
            return true;
        }
        for key in ["exit_code", "exitCode", "returncode"] {
            if let Some(v) = r.get(key) {
                if v.is_integer() && v.as_i64() != Some(0) {
                    return true;
                }
            }
        }
    }
    false
}

fn first_truthy_str(obj: &JsonValue, keys: &[&str]) -> String {
    for k in keys {
        if let Some(v) = obj.get(k) {
            if !matches!(v, JsonValue::Null | JsonValue::Bool(false)) {
                let s = v.to_string_value();
                if !s.is_empty() && s != "0" {
                    return s;
                }
            }
        }
    }
    String::new()
}

fn read_stdin_bounded() -> String {
    if io::stdin().is_terminal() {
        return String::new();
    }
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = String::new();
        let _ = io::stdin().take(2 * 1024 * 1024).read_to_string(&mut buf);
        let _ = tx.send(buf);
    });
    rx.recv_timeout(Duration::from_millis(120))
        .unwrap_or_default()
}

fn parse_source_arg() -> String {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut source = "claude".to_string();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--source" {
            if i + 1 < args.len() {
                let v = args[i + 1].trim();
                if !v.is_empty() {
                    source = v.to_string();
                }
                i += 2;
                continue;
            }
        } else if let Some(rest) = a.strip_prefix("--source=") {
            let v = rest.trim();
            if !v.is_empty() {
                source = v.to_string();
            }
        }
        i += 1;
    }
    source
}

fn run() -> i32 {
    if env::args().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return 0;
    }

    let source = parse_source_arg();
    let raw = read_stdin_bounded();
    if raw.trim().is_empty() {
        return 0;
    }
    let Ok(payload @ JsonValue::Object(_)) = json::parse(&raw) else {
        return 0;
    };

    let tool_name = payload
        .get("tool_name")
        .map(|v| v.to_string_value())
        .unwrap_or_default();
    if tool_name.is_empty() || tool_name.starts_with("mcp__") {
        return 0;
    }

    let empty_obj = JsonValue::Object(Vec::new());
    let tool_input = match payload.get("tool_input") {
        Some(v @ JsonValue::Object(_)) => v,
        _ => &empty_obj,
    };

    let (kind, detail) = if is_cmd_tool(&tool_name) {
        (
            "cmd",
            first_truthy_str(tool_input, &["command", "CommandLine", "cmd"]),
        )
    } else if is_edit_tool(&tool_name) {
        (
            "edit",
            first_truthy_str(
                tool_input,
                &["notebook_path", "file_path", "TargetFile", "Path", "path"],
            ),
        )
    } else {
        return 0;
    };

    let status = if is_error_response(&payload) {
        "error"
    } else {
        "ok"
    };

    let entry = JsonValue::obj(vec![
        ("ts", JsonValue::str_val(utc_now_iso())),
        ("kind", JsonValue::str_val(kind)),
        ("source", JsonValue::str_val(source)),
        ("name", JsonValue::str_val(tool_name)),
        ("server", JsonValue::str_val("")),
        ("status", JsonValue::str_val(status)),
        ("durationMs", JsonValue::Null),
        (
            "detail",
            JsonValue::str_val(redact_text(&detail, DETAIL_LIMIT)),
        ),
    ]);

    let _ = write_activity_entry(&entry);
    0
}

fn main() {
    let code = std::panic::catch_unwind(run).unwrap_or(0);
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_error_detection() {
        let err1 = json::parse(r#"{"error":"boom"}"#).unwrap();
        assert!(is_error_response(&err1));

        let err2 = json::parse(r#"{"tool_response":{"exit_code":2}}"#).unwrap();
        assert!(is_error_response(&err2));

        let ok = json::parse(r#"{"tool_response":{"exit_code":0,"is_error":false}}"#).unwrap();
        assert!(!is_error_response(&ok));
    }
}
