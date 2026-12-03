use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{self, IsTerminal, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use agent_board_hook::activity::{
    added_lines_diff, detect_test_weakening,
    find_locked_test_hit, is_override_active, is_test_file_path, is_verify_command,
    normalize_loop_path, read_parsed_loop_state,
    red_first_enabled, redact_text, remove_zero_progress_rollback_checkpoints,
    update_loop_state, utc_now_iso, write_activity_entry,
};
use agent_board_hook::http::request_api;
use agent_board_hook::json::{self, JsonValue};
use agent_board_hook::sha256::Sha256;
use agent_board_hook::shell::{parse_shell_targets, shlex_split};

const VERSION: &str = "9router-pretool-guard 0.1.0";
const MAX_STDIN_BYTES: usize = 4 * 1024 * 1024;
const STDIN_TIMEOUT_MS: u64 = 200;
const CMD_PARSER_MAX_CHARS: usize = 128_000;
const MAX_WINDOW: usize = 20;
const DOOM_WARN_THRESHOLD: usize = 3;
const DOOM_BLOCK_THRESHOLD: usize = 4;
const EDIT_THRASH_THRESHOLD: usize = 4;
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

fn normalize_tool_name(tool: &str) -> &str {
    if tool.starts_with("mcp__") {
        tool.rsplit("__").next().unwrap_or(tool)
    } else {
        tool
    }
}

fn write_action_for(tool: &str) -> Option<&'static str> {
    match normalize_tool_name(tool) {
        "Edit" | "edit_file" | "replace" | "replace_file_content" | "file_patch"
        | "file_insert" => Some("replace"),
        "MultiEdit" | "multi_replace_file_content" | "NotebookEdit" | "file_batch" => {
            Some("multi_replace")
        }
        "Write" | "write_file" | "write_to_file" | "file_write" | "ApplyPatch"
        | "apply_patch" | "Create" | "create_file" => Some("create"),
        "Delete" | "delete_file" | "remove_file" => Some("delete"),
        _ => None,
    }
}

fn is_passthrough_tool(tool: &str) -> bool {
    matches!(
        normalize_tool_name(tool),
        "Read"
            | "read_file"
            | "file_read"
            | "Glob"
            | "glob"
            | "Grep"
            | "grep_search"
            | "LS"
            | "list_directory"
            | "Bash"
            | "run_command"
            | "run_shell_command"
            | "WebFetch"
            | "web_fetch"
            | "WebSearch"
            | "google_web_search"
            | "TodoWrite"
            | "Task"
    )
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

fn log_block(tool: &str, reason: &str, detail: &str) {
    let msg = if detail.is_empty() {
        reason.to_string()
    } else {
        format!("{}: {}", reason, detail)
    };
    let name = if tool.is_empty() { "guard" } else { tool };
    let entry = JsonValue::obj(vec![
        ("ts", JsonValue::str_val(utc_now_iso())),
        ("kind", JsonValue::str_val("guard")),
        ("source", JsonValue::str_val("claude")),
        ("name", JsonValue::str_val(name)),
        ("server", JsonValue::str_val("")),
        ("status", JsonValue::str_val("blocked")),
        ("durationMs", JsonValue::Null),
        ("detail", JsonValue::str_val(redact_text(&msg, 220))),
    ]);
    let _ = write_activity_entry(&entry);
}

fn read_stdin_bounded() -> Result<String, &'static str> {
    if io::stdin().is_terminal() {
        return Ok("{}".to_string());
    }
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = Vec::new();
        let mut handle = io::stdin().take((MAX_STDIN_BYTES + 1) as u64);
        let res = handle.read_to_end(&mut buf).map(|_| buf);
        let _ = tx.send(res);
    });
    match rx.recv_timeout(Duration::from_millis(STDIN_TIMEOUT_MS)) {
        Ok(Ok(buf)) => {
            if buf.len() > MAX_STDIN_BYTES {
                return Err("stdin exceeds 4 MiB limit");
            }
            Ok(String::from_utf8_lossy(&buf).into_owned())
        }
        Ok(Err(_)) => Err("stdin read error"),
        Err(_) => Err("stdin read timeout"),
    }
}

fn nfkc_fullwidth(input: &str) -> String {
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

fn strip_ansi_and_nul(input: &str) -> String {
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

fn decode_ansi_c_body(body: &str) -> String {
    let bytes = body.as_bytes();
    let mut out = String::with_capacity(body.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            if next == b'x' && i + 3 < bytes.len() {
                if let Ok(hex) = std::str::from_utf8(&bytes[i + 2..i + 4]) {
                    if let Ok(val) = u32::from_str_radix(hex, 16) {
                        if let Some(ch) = char::from_u32(val) {
                            out.push(ch);
                            i += 4;
                            continue;
                        }
                    }
                }
            }
            if (b'0'..=b'7').contains(&next) {
                let mut end = i + 2;
                while end < bytes.len() && end < i + 4 && (b'0'..=b'7').contains(&bytes[end]) {
                    end += 1;
                }
                if let Ok(oct) = std::str::from_utf8(&bytes[i + 1..end]) {
                    if let Ok(val) = u32::from_str_radix(oct, 8) {
                        if let Some(ch) = char::from_u32(val) {
                            out.push(ch);
                            i = end;
                            continue;
                        }
                    }
                }
            }
            match next {
                b'n' => {
                    out.push('\n');
                    i += 2;
                    continue;
                }
                b'r' => {
                    out.push('\r');
                    i += 2;
                    continue;
                }
                b't' => {
                    out.push('\t');
                    i += 2;
                    continue;
                }
                b'\'' => {
                    out.push('\'');
                    i += 2;
                    continue;
                }
                b'"' => {
                    out.push('"');
                    i += 2;
                    continue;
                }
                b'\\' => {
                    out.push('\\');
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        let ch = body[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn decode_ansi_c_quotes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'$' && bytes[i + 1] == b'\'' {
            let mut j = i + 2;
            let mut closed = false;
            while j < bytes.len() {
                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                    let next_len = input[j + 1..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                    j += 1 + next_len;
                    continue;
                }
                if bytes[j] == b'\'' {
                    closed = true;
                    break;
                }
                let ch = input[j..].chars().next().unwrap();
                j += ch.len_utf8();
            }
            if closed {
                let body = &input[i + 2..j];
                out.push_str(&decode_ansi_c_body(body));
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

fn strip_line_continuations(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < bytes.len() && bytes[i + 1] == b'\r' && bytes[i + 2] == b'\n' {
                i += 3;
                continue;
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

fn replace_ifs(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"${IFS") {
            if let Some(close_rel) = bytes[i + 5..].iter().position(|&b| b == b'}') {
                out.push(' ');
                i = i + 5 + close_rel + 1;
                continue;
            }
        }
        if bytes[i..].starts_with(b"$IFS") {
            let after = i + 4;
            if after >= bytes.len() || !is_word_byte(bytes[after]) {
                out.push(' ');
                i = after;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn remove_empty_quotes_and_unescape(input: &str) -> String {
    let without_empty = input.replace("''", "").replace("\"\"", "");
    let bytes = without_empty.as_bytes();
    let mut out = String::with_capacity(without_empty.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            if next.is_ascii_alphanumeric() || matches!(next, b'_' | b'.' | b'/' | b'-') {
                out.push(next as char);
                i += 2;
                continue;
            }
        }
        let ch = without_empty[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn normalize_shell_command(command: &str) -> String {
    let s1 = nfkc_fullwidth(command);
    let s2 = strip_ansi_and_nul(&s1);
    let s3 = decode_ansi_c_quotes(&s2);
    let s4 = strip_line_continuations(&s3);
    let s5 = replace_ifs(&s4);
    remove_empty_quotes_and_unescape(&s5)
}

fn match_rm_root(s: &str, require_r_before_f: bool) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i + 2 <= bytes.len() {
        let word_start = i == 0 || !is_word_byte(bytes[i - 1]);
        if word_start
            && bytes[i..].starts_with(b"rm")
            && (i + 2 == bytes.len() || !is_word_byte(bytes[i + 2]))
        {
            let mut j = i + 2;
            let ws_start = j;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j > ws_start && j < bytes.len() && bytes[j] == b'-' {
                j += 1;
                let flags_start = j;
                while j < bytes.len() && bytes[j].is_ascii_lowercase() {
                    j += 1;
                }
                let flags = &bytes[flags_start..j];
                let has_order = if require_r_before_f {
                    if let Some(rp) = flags.iter().position(|&b| b == b'r') {
                        flags[rp + 1..].contains(&b'f')
                    } else {
                        false
                    }
                } else if let Some(fp) = flags.iter().position(|&b| b == b'f') {
                    flags[fp + 1..].contains(&b'r')
                } else {
                    false
                };
                if has_order {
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
        i += 1;
    }
    false
}

fn is_dev_target(slice: &[u8]) -> Option<usize> {
    if !slice.starts_with(b"/dev/") {
        return None;
    }
    let rest = &slice[5..];
    let prefixes: &[&[u8]] = &[b"sd", b"nvme", b"hd", b"mmcblk", b"vd", b"xvd"];
    for p in prefixes {
        if rest.starts_with(p) {
            let mut k = p.len();
            while k < rest.len() && (rest[k].is_ascii_lowercase() || rest[k].is_ascii_digit()) {
                k += 1;
            }
            let total = 5 + k;
            if total == slice.len() || !is_word_byte(slice[total]) {
                return Some(total);
            }
        }
    }
    None
}

fn match_raw_device_redirect(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'>' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if is_dev_target(&bytes[j..]).is_some() {
                return true;
            }
        }
    }
    false
}

fn match_dd_dev(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        let word_start = i == 0 || !is_word_byte(bytes[i - 1]);
        if word_start
            && bytes[i..].starts_with(b"dd")
            && (i + 2 == bytes.len() || !is_word_byte(bytes[i + 2]))
        {
            let line_end = bytes[i + 2..]
                .iter()
                .position(|&b| b == b'\n')
                .map(|p| i + 2 + p)
                .unwrap_or(bytes.len());
            let line = &bytes[i + 2..line_end];
            for k in 0..line.len() {
                let b_start = k == 0 || !is_word_byte(line[k - 1]);
                if b_start && line[k..].starts_with(b"of=") && is_dev_target(&line[k + 3..]).is_some() {
                    return true;
                }
            }
        }
    }
    false
}

fn is_cmd_boundary_start(bytes: &[u8], pos: usize) -> Option<usize> {
    if pos == 0 {
        return Some(0);
    }
    if bytes[pos - 1] == b';' || bytes[pos - 1] == b'&' || bytes[pos - 1] == b'|' {
        return Some(pos);
    }
    if pos >= 2 && bytes[pos - 2] == b'$' && bytes[pos - 1] == b'(' {
        return Some(pos);
    }
    None
}

fn skip_cmd_sep_ws(bytes: &[u8], i: usize) -> Option<usize> {
    if i == 0 {
        let mut j = 0;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        return Some(j);
    }
    if matches!(bytes[i - 1], b';' | b'&' | b'|' | b'\n') {
        let mut j = i;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        return Some(j);
    }
    if i >= 2 && bytes[i - 2] == b'$' && bytes[i - 1] == b'(' {
        let mut j = i;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        return Some(j);
    }
    None
}

fn skip_optional_sudo(bytes: &[u8], pos: usize) -> usize {
    if bytes[pos..].starts_with(b"sudo") {
        let mut j = pos + 4;
        let ws = j;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j > ws {
            return j;
        }
    }
    pos
}

fn match_mkfs(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        let Some(cmd_start) = skip_cmd_sep_ws(bytes, i) else {
            continue;
        };
        let cmd_pos = skip_optional_sudo(bytes, cmd_start);
        if bytes[cmd_pos..].starts_with(b"mkfs") {
            let mut j = cmd_pos + 4;
            if j < bytes.len() && bytes[j] == b'.' {
                let ext_start = j + 1;
                let mut k = ext_start;
                while k < bytes.len() && (bytes[k].is_ascii_lowercase() || bytes[k].is_ascii_digit()) {
                    k += 1;
                }
                if k > ext_start {
                    j = k;
                }
            }
            if j == bytes.len() || !is_word_byte(bytes[j]) {
                return true;
            }
        }
    }
    false
}

fn match_fork_bomb(s: &str) -> bool {
    let compact: String = s.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    compact.contains(":(){:|:&};:")
}

fn match_kill_all(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for i in 0..bytes.len() {
        let Some(cmd_start) = skip_cmd_sep_ws(bytes, i) else {
            continue;
        };
        let cmd_pos = skip_optional_sudo(bytes, cmd_start);
        if bytes[cmd_pos..].starts_with(b"kill") {
            let mut j = cmd_pos + 4;
            let mut saw_ws = false;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                saw_ws = true;
                j += 1;
            }
            if !saw_ws {
                continue;
            }
            while j < bytes.len() && bytes[j] == b'-' {
                if bytes[j..].starts_with(b"-1")
                    && (j + 2 == bytes.len() || !is_word_byte(bytes[j + 2]))
                {
                    return true;
                }
                j += 1;
                while j < bytes.len() && !bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                let ws = j;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j == ws {
                    break;
                }
            }
        }
    }
    false
}

fn match_power_control(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let cmds: &[&[u8]] = &[b"shutdown", b"reboot", b"halt", b"poweroff"];
    for i in 0..bytes.len() {
        let Some(cmd_start) = skip_cmd_sep_ws(bytes, i) else {
            continue;
        };
        let cmd_pos = skip_optional_sudo(bytes, cmd_start);
        for c in cmds {
            if bytes[cmd_pos..].starts_with(c) {
                let after = cmd_pos + c.len();
                if after == bytes.len() || !is_word_byte(bytes[after]) {
                    let next_ch = bytes.get(after).copied();
                    if next_ch == Some(b'-') {
                        continue;
                    }
                    if next_ch == Some(b'.') {
                        let is_exe = bytes[after + 1..].starts_with(b"exe")
                            && (after + 4 == bytes.len() || !is_word_byte(bytes[after + 4]));
                        if !is_exe {
                            continue;
                        }
                    }
                    return true;
                }
            }
        }
    }
    let _ = is_cmd_boundary_start(bytes, 0);
    false
}

fn check_hardline_candidate(s: &str) -> Option<&'static str> {
    if s.to_ascii_lowercase().contains(".vault-key") {
        return Some("vault-key access");
    }
    if match_rm_root(s, true) {
        return Some("rm -rf root/wildcard");
    }
    if match_rm_root(s, false) {
        return Some("rm -fr root/wildcard");
    }
    if match_raw_device_redirect(s) {
        return Some("raw device redirect");
    }
    if match_dd_dev(s) {
        return Some("raw disk wipe via dd");
    }
    if match_mkfs(s) {
        return Some("filesystem format");
    }
    if match_fork_bomb(s) {
        return Some("fork bomb");
    }
    if match_kill_all(s) {
        return Some("kill all processes");
    }
    if match_power_control(s) {
        return Some("host power control");
    }
    None
}

pub fn detect_hardline_command(command: &str) -> Option<&'static str> {
    if command.is_empty() {
        return None;
    }
    if command.chars().count() > CMD_PARSER_MAX_CHARS {
        return Some("command exceeds hardline parser budget (128000 chars)");
    }
    if let Some(hit) = check_hardline_candidate(command) {
        return Some(hit);
    }
    let normalized = normalize_shell_command(command);
    check_hardline_candidate(&normalized)
}

fn sha256_hex_prefix(input: &[u8], hex_chars: usize) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    let full = hasher.finalize_hex();
    full[..hex_chars.min(full.len())].to_string()
}

fn canonicalize_json_for_hash(val: &JsonValue) -> JsonValue {
    match val {
        JsonValue::Object(entries) => {
            let mut map: BTreeMap<String, JsonValue> = BTreeMap::new();
            for (k, v) in entries {
                map.insert(k.clone(), canonicalize_json_for_hash(v));
            }
            JsonValue::Object(map.into_iter().collect())
        }
        JsonValue::Array(items) => {
            JsonValue::Array(items.iter().map(canonicalize_json_for_hash).collect())
        }
        other => other.clone(),
    }
}

fn fingerprint_tool_call(tool_name: &str, tool_input: &JsonValue) -> String {
    let obj = JsonValue::obj(vec![
        ("a", canonicalize_json_for_hash(tool_input)),
        ("t", JsonValue::str_val(tool_name)),
    ]);
    let canonical = obj.serialize();
    sha256_hex_prefix(canonical.as_bytes(), 24)
}

fn extract_target_file_for_loop(tool_input: &JsonValue) -> String {
    for key in ["file_path", "TargetFile", "Path", "path", "notebook_path"] {
        if let Some(s) = tool_input.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    if let Some(ops) = tool_input.get("operations").and_then(|v| v.as_array()) {
        for op in ops {
            if let Some(s) = op.get("path").and_then(|v| v.as_str()) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
    }
    String::new()
}

fn check_and_record_loop_guard(
    session_id: &str,
    tool_name: &str,
    tool_input: &JsonValue,
) -> (&'static str, String) {
    if session_id.is_empty() || tool_name.is_empty() {
        return ("ok", String::new());
    }
    let fp = fingerprint_tool_call(tool_name, tool_input);
    let is_write = write_action_for(tool_name).is_some() && !is_passthrough_tool(tool_name);
    let target = if is_write {
        extract_target_file_for_loop(tool_input)
    } else {
        String::new()
    };
    let norm_tool = normalize_tool_name(tool_name);
    let is_cmd = matches!(
        norm_tool,
        "Bash" | "run_command" | "run_shell_command" | "cmd_run"
    );
    let cmd_str = if is_cmd {
        extract_command(tool_input)
    } else {
        String::new()
    };

    update_loop_state(session_id, |state| {
        state.window.push(fp.clone());
        if state.window.len() > MAX_WINDOW {
            let excess = state.window.len() - MAX_WINDOW;
            state.window.drain(..excess);
        }

        let repeats = state.window.iter().filter(|x| *x == &fp).count();
        let mut status = "ok";
        let mut message = String::new();
        if repeats >= DOOM_BLOCK_THRESHOLD {
            status = "block";
            message = format!(
                "Doom-loop blocked: '{}' called {} identical times in last {} calls. Change arguments or diagnose root cause before retrying.",
                tool_name,
                repeats,
                state.window.len()
            );
        } else if repeats >= DOOM_WARN_THRESHOLD {
            status = "warn";
            message = format!(
                "Doom-loop warning: '{}' repeated {} identical times. Re-verify assumptions before repeating again.",
                tool_name, repeats
            );
        }

        if is_write {
            if !is_override_active()
                && (state.zero_progress.auto_stopped || state.zero_progress.turns >= 3)
            {
                status = "block";
                message = format!(
                    "Zero-progress 3-turn limit reached (turns={}): blocking edit to '{}' and rolling back to clean checkpoint.",
                    state.zero_progress.turns,
                    if target.is_empty() { tool_name } else { &target }
                );
                return (status, message);
            }
            if !target.is_empty() {
                let streak = state.edit_streaks.get(&target).copied().unwrap_or(0) + 1;
                state.edit_streaks.insert(target.clone(), streak);
                if streak as usize >= EDIT_THRASH_THRESHOLD && status == "ok" {
                    status = "warn";
                    message = format!(
                        "Edit-thrash warning: '{}' edited {} consecutive times without a verification run. Run a syntax or test check before editing again.",
                        target, streak
                    );
                }
            }
            if status == "ok" {
                let best_strike = state
                    .error_strikes
                    .values()
                    .max_by_key(|(c, _, ts)| (*c, *ts))
                    .map(|(c, s, _)| (*c, s.clone()));
                if let Some((count, sample)) = &best_strike {
                    if *count >= 3 {
                        status = "warn";
                        message = format!(
                            "Repeated error signature ({}x+): consider calling fs_undo to revert to a clean checkpoint and change strategy ({}).",
                            count, sample
                        );
                    } else if *count == 2 {
                        status = "warn";
                        message = format!(
                            "Repeated error signature (2x): read definitions and callers instead of guessing ({}).",
                            sample
                        );
                    }
                }
            }
        } else if is_cmd && is_verify_command(&cmd_str) {
            state.edit_streaks.clear();
        }

        (status, message)
    })
    .unwrap_or(("ok", String::new()))
}

fn extract_extra_shell_write_targets(command: &str) -> Vec<String> {
    let tokens = match shlex_split(command) {
        Ok(t) => t,
        Err(()) => command.split_whitespace().map(|s| s.to_string()).collect(),
    };
    let mut out = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let cmd = Path::new(&tokens[i])
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&tokens[i]);
        if cmd == "tee" {
            for arg in &tokens[i + 1..] {
                if matches!(arg.as_str(), "&&" | "||" | ";" | "|") {
                    break;
                }
                if !arg.starts_with('-') && arg != "/dev/null" {
                    out.push(arg.clone());
                }
            }
        } else if cmd == "sed" || cmd == "perl" {
            let mut has_inplace = false;
            let mut non_flags = Vec::new();
            let mut expect_expr = false;
            let mut has_explicit_expr = false;
            for arg in &tokens[i + 1..] {
                if matches!(arg.as_str(), "&&" | "||" | ";" | "|") {
                    break;
                }
                if expect_expr {
                    expect_expr = false;
                    has_explicit_expr = true;
                    continue;
                }
                if arg == "-i"
                    || arg.starts_with("-i")
                    || arg == "--in-place"
                    || arg.starts_with("--in-place=")
                    || arg == "-pi"
                    || arg.starts_with("-pi")
                {
                    has_inplace = true;
                } else if arg == "-e" || arg == "-f" {
                    expect_expr = true;
                } else if arg.starts_with("-e") || arg.starts_with("-f") {
                    has_explicit_expr = true;
                } else if !arg.starts_with('-') {
                    non_flags.push(arg.clone());
                }
            }
            if has_inplace {
                if has_explicit_expr {
                    out.extend(non_flags);
                } else if non_flags.len() >= 2 {
                    out.extend(non_flags.into_iter().skip(1));
                }
            }
        }
        i += 1;
    }
    out
}

fn check_bash_locked_test_mutation(
    session_id: &str,
    command: &str,
    cwd: &Path,
) -> (Result<(), String>, Vec<String>, bool) {
    let cwd_str = cwd.to_string_lossy();
    let (mut targets, detected_op) = parse_shell_targets(command, &cwd_str);
    for extra in extract_extra_shell_write_targets(command) {
        if !targets.contains(&extra) {
            targets.push(extra);
        }
    }
    let has_mutation = detected_op.is_some() || !targets.is_empty();
    if red_first_enabled() {
        if !session_id.is_empty() && !targets.is_empty() {
            if let Some(hit) = find_locked_test_hit(session_id, &targets, cwd) {
                return (
                    Err(format!(
                        "Locked Red-First: test file '{}' is read-only until failing tests pass. Set NINEROUTER_OVERRIDE=1 or NINEROUTER_LOCKED_RED_FIRST=0 to override.",
                        hit
                    )),
                    targets,
                    has_mutation,
                );
            }
        }
        let mutates_test = targets.iter().any(|t| {
            let norm = normalize_loop_path(t, cwd);
            !norm.is_empty() && is_test_file_path(Path::new(&norm))
        }) || (has_mutation && command.split_whitespace().any(|tok| is_test_file_path(Path::new(tok))));
        if mutates_test {
            if let Some(tok) = detect_test_weakening(command) {
                return (
                    Err(format!(
                        "Locked Red-First: test-weakening shell edit ('{}') blocked.",
                        tok
                    )),
                    targets,
                    has_mutation,
                );
            }
        }
    }
    (Ok(()), targets, has_mutation)
}

fn check_test_weakening_for_tool(
    tool: &str,
    tool_input: &JsonValue,
    targets: &[String],
    cwd: &Path,
) -> Result<(), String> {
    if !red_first_enabled() {
        return Ok(());
    }
    let norm = normalize_tool_name(tool);
    if norm == "file_batch" {
        if let Some(ops) = tool_input.get("operations").and_then(|v| v.as_array()) {
            for op in ops {
                let raw_path = op.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let abs = normalize_loop_path(raw_path, cwd);
                if abs.is_empty() || !is_test_file_path(Path::new(&abs)) {
                    continue;
                }
                let action = op.get("action").and_then(|v| v.as_str()).unwrap_or("");
                let added = match action {
                    "write" => {
                        let new_c = op.get("content").and_then(|v| v.as_str()).unwrap_or("");
                        let old_c = fs::read_to_string(&abs).unwrap_or_default();
                        added_lines_diff(&old_c, new_c)
                    }
                    "patch" => {
                        let old_s = op.get("old").and_then(|v| v.as_str()).unwrap_or("");
                        let new_s = op.get("new").and_then(|v| v.as_str()).unwrap_or("");
                        added_lines_diff(old_s, new_s)
                    }
                    "insert" => op.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    _ => String::new(),
                };
                if let Some(tok) = detect_test_weakening(&added) {
                    return Err(format!(
                        "Locked Red-First: test-weakening edit ('{}') blocked on '{}'.",
                        tok, raw_path
                    ));
                }
            }
        }
        return Ok(());
    }

    for raw_path in targets {
        let abs = normalize_loop_path(raw_path, cwd);
        if abs.is_empty() || !is_test_file_path(Path::new(&abs)) {
            continue;
        }
        let added = match norm {
            "MultiEdit" | "multi_replace_file_content" => {
                let mut chunks = Vec::new();
                if let Some(arr) = tool_input
                    .get("edits")
                    .or_else(|| tool_input.get("ReplacementChunks"))
                    .and_then(|v| v.as_array())
                {
                    for e in arr {
                        let o = e
                            .get("old_string")
                            .or_else(|| e.get("old"))
                            .or_else(|| e.get("TargetContent"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let n = e
                            .get("new_string")
                            .or_else(|| e.get("new"))
                            .or_else(|| e.get("ReplacementContent"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        chunks.push(added_lines_diff(o, n));
                    }
                }
                chunks.join("\n")
            }
            "Write" | "write_file" | "write_to_file" | "file_write" | "Create" | "create_file" => {
                let new_c = tool_input
                    .get("content")
                    .or_else(|| tool_input.get("CodeContent"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let old_c = fs::read_to_string(&abs).unwrap_or_default();
                added_lines_diff(&old_c, new_c)
            }
            "file_insert" => tool_input.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            "NotebookEdit" => tool_input.get("new_source").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            _ => {
                let old_s = tool_input
                    .get("old_string")
                    .or_else(|| tool_input.get("old"))
                    .or_else(|| tool_input.get("TargetContent"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let new_s = tool_input
                    .get("new_string")
                    .or_else(|| tool_input.get("new"))
                    .or_else(|| tool_input.get("ReplacementContent"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                added_lines_diff(old_s, new_s)
            }
        };
        if let Some(tok) = detect_test_weakening(&added) {
            return Err(format!(
                "Locked Red-First: test-weakening edit ('{}') blocked on '{}'.",
                tok, raw_path
            ));
        }
    }
    Ok(())
}

fn attempt_auto_rollback(session_id: &str, cwd: &Path) -> String {
    let checkpoints = read_parsed_loop_state(session_id)
        .zero_progress
        .rollback_checkpoints;
    let cp_hint = if checkpoints.is_empty() {
        "last".to_string()
    } else {
        checkpoints.join(", ")
    };
    if env::var("NINEROUTER_AUTO_ROLLBACK").ok().as_deref() != Some("1") {
        return format!(
            "Auto-rollback skipped (set NINEROUTER_AUTO_ROLLBACK=1); call fs_undo with checkpointId: [{}].",
            cp_hint
        );
    }
    let port = env::var("NINEROUTER_PORT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env::var("PORT").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "20128".to_string());
    let cwd_str = cwd.to_string_lossy().into_owned();
    let targets: Vec<String> = if checkpoints.is_empty() {
        vec!["last".to_string()]
    } else {
        checkpoints.iter().rev().cloned().collect()
    };
    let mut restored_ids = Vec::new();
    let mut failed = Vec::new();
    for cp in &targets {
        let req = JsonValue::obj(vec![
            ("action", JsonValue::str_val("shadow.restore")),
            ("id", JsonValue::str_val(cp)),
            ("sessionId", JsonValue::str_val(session_id)),
            ("dryRun", JsonValue::Bool(false)),
            ("force", JsonValue::Bool(false)),
            ("cwd", JsonValue::str_val(&cwd_str)),
            ("projectRoot", JsonValue::str_val(&cwd_str)),
        ]);
        match request_api("POST", "/api/native-agents", Some(&req), &port, 600) {
            Ok((status, _)) if (200..300).contains(&status) => {
                restored_ids.push(cp.clone());
            }
            Ok((status, body)) => {
                failed.push(format!("{}(http {}:{})", cp, status, body.chars().take(80).collect::<String>()));
            }
            Err(e) => {
                failed.push(format!("{}({})", cp, e));
            }
        }
    }
    if !restored_ids.is_empty() {
        remove_zero_progress_rollback_checkpoints(session_id, &restored_ids);
    }
    if failed.is_empty() {
        format!(
            "Clean rollback executed via shadow.restore ({} checkpoint(s): {}).",
            restored_ids.len(),
            targets.join(", ")
        )
    } else {
        format!(
            "Rollback partial ({}/{} ok); failed [{}]; fallback fs_undo checkpointId=[{}].",
            restored_ids.len(),
            targets.len(),
            failed.join("; "),
            cp_hint
        )
    }
}

fn expand_home_and_vars(raw: &str) -> String {
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    let mut s = if raw == "~" {
        home
    } else if let Some(rest) = raw.strip_prefix("~/") {
        format!("{}/{}", home.trim_end_matches('/'), rest)
    } else {
        raw.to_string()
    };
    if s.contains('$') {
        let bytes = s.as_bytes();
        let mut out = String::with_capacity(s.len());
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
                } else if is_word_byte(bytes[i + 1]) {
                    let mut j = i + 1;
                    while j < bytes.len() && is_word_byte(bytes[j]) {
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
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        s = out;
    }
    s
}

enum OwnedComp {
    Root,
    Cur,
    Parent,
    Normal(std::ffi::OsString),
}

fn push_path_components(p: &Path, into: &mut Vec<OwnedComp>) {
    for c in p.components() {
        match c {
            Component::RootDir => into.push(OwnedComp::Root),
            Component::CurDir => into.push(OwnedComp::Cur),
            Component::ParentDir => into.push(OwnedComp::Parent),
            Component::Normal(s) => into.push(OwnedComp::Normal(s.to_os_string())),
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
    let mut queue: std::collections::VecDeque<OwnedComp> = initial.into();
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

struct SandboxConfig {
    enabled: bool,
    allowed_workspaces: Vec<String>,
    forbidden_directories: Vec<String>,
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
                    let s = item.as_str().ok_or(())?;
                    if s.is_empty() {
                        return Err(());
                    }
                    out.push(s.to_string());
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

fn is_hex(b: u8) -> bool {
    b.is_ascii_hexdigit()
}

fn is_alnum_dash_underscore(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn scan_secrets_in_text(text: &str) -> Option<&'static str> {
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
            && (rest[..7].eq_ignore_ascii_case(b"sk-ant-"))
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
            && (rest[3..7].eq_ignore_ascii_case(b"live")
                || rest[3..7].eq_ignore_ascii_case(b"test"))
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
                    while p3 < rest.len()
                        && (is_alnum_dash_underscore(rest[p3]) || rest[p3] == b'=')
                    {
                        p3 += 1;
                    }
                    if p3 - s3 >= 5 {
                        return Some("JWT Token");
                    }
                }
            }
        }

        if let Some(hit) = match_kv_secret(bytes, i) {
            return Some(hit);
        }
    }
    let _ = is_hex(b'0');
    None
}

fn match_kv_secret(bytes: &[u8], i: usize) -> Option<&'static str> {
    if i > 0 && (is_alnum_dash_underscore(bytes[i - 1]) || bytes[i - 1] == b'.') {
        return None;
    }
    if !(bytes[i].is_ascii_alphabetic() || bytes[i] == b'_') {
        return None;
    }
    let mut key_end = i;
    while key_end < bytes.len() && is_alnum_dash_underscore(bytes[key_end]) && key_end - i < 64 {
        key_end += 1;
    }
    let ident = &bytes[i..key_end];
    let api_keys: &[&[u8]] = &[b"api_key", b"api-key", b"apikey"];
    for kw in api_keys {
        let matched = ident.eq_ignore_ascii_case(kw)
            || (ident.len() > kw.len()
                && (ident[ident.len() - kw.len() - 1] == b'_'
                    || ident[ident.len() - kw.len() - 1] == b'-')
                && ident[ident.len() - kw.len()..].eq_ignore_ascii_case(kw));
        if matched {
            if let Some(val_len) = scan_quoted_kv_value(&bytes[key_end..], false) {
                if val_len >= 20 {
                    return Some("API Key");
                }
            }
        }
    }
    let secret_keys: &[&[u8]] = &[
        b"password",
        b"passwd",
        b"secret",
        b"secret_key",
        b"secret_access_key",
        b"token",
    ];
    for kw in secret_keys {
        let matched = ident.eq_ignore_ascii_case(kw)
            || (ident.len() > kw.len()
                && (ident[ident.len() - kw.len() - 1] == b'_'
                    || ident[ident.len() - kw.len() - 1] == b'-')
                && ident[ident.len() - kw.len()..].eq_ignore_ascii_case(kw));
        if matched {
            if let Some(val_len) = scan_quoted_kv_value(&bytes[key_end..], true) {
                if val_len >= 8 {
                    return Some("Secret/Token");
                }
            }
        }
    }
    None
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
        if b.is_ascii_whitespace() || b == b'\'' || b == b'"' {
            return None;
        }
        if !allow_any_non_ws && !is_alnum_dash_underscore(b) {
            return None;
        }
        j += 1;
    }
    None
}

fn collect_text_values(val: &JsonValue, out: &mut Vec<String>) {
    match val {
        JsonValue::String(s) => out.push(s.clone()),
        JsonValue::Array(arr) => {
            for item in arr {
                collect_text_values(item, out);
            }
        }
        JsonValue::Object(entries) => {
            for (_, v) in entries {
                collect_text_values(v, out);
            }
        }
        _ => {}
    }
}

fn extract_command(tool_input: &JsonValue) -> String {
    for key in ["command", "CommandLine", "cmd"] {
        if let Some(val) = tool_input.get(key) {
            if let Some(s) = val.as_str() {
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
    }
    String::new()
}

fn extract_write_targets(tool: &str, tool_input: &JsonValue) -> Vec<String> {
    let norm = normalize_tool_name(tool);
    if norm == "file_batch" {
        let mut out = Vec::new();
        if let Some(ops) = tool_input.get("operations").and_then(|v| v.as_array()) {
            for op in ops {
                if let Some(p) = op.get("path").and_then(|v| v.as_str()) {
                    if !p.trim().is_empty() {
                        out.push(p.to_string());
                    }
                }
            }
        }
        return out;
    }
    if norm == "NotebookEdit" {
        if let Some(s) = tool_input
            .get("notebook_path")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return vec![s.to_string()];
        }
        return Vec::new();
    }
    for key in ["file_path", "TargetFile", "Path", "path"] {
        if let Some(s) = tool_input.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                return vec![s.to_string()];
            }
        }
    }
    Vec::new()
}

fn evaluate_pre_edit(
    root: &Path,
    file_path: &str,
    action: &str,
    cwd_raw: &str,
    tool_input: &JsonValue,
) -> Result<(), String> {
    if file_path.is_empty() {
        return Err("[BLOCK] Invalid target or sandbox configuration".to_string());
    }
    let cwd_expanded = expand_home_and_vars(cwd_raw);
    let cwd_canon = fs::canonicalize(&cwd_expanded)
        .map_err(|_| "[BLOCK] Invalid target or sandbox configuration".to_string())?;
    if !cwd_canon.is_dir() {
        return Err("[BLOCK] Invalid target or sandbox configuration".to_string());
    }

    let target = resolve_path_non_strict(file_path, &cwd_canon)
        .map_err(|_| "[BLOCK] Invalid target or sandbox configuration".to_string())?;
    let sandbox_cfg = load_sandbox_config(root)
        .map_err(|_| "[BLOCK] Invalid target or sandbox configuration".to_string())?;

    if let Ok(ws_root) = env::var("NINEROUTER_WORKSPACE_ROOT") {
        let trimmed = ws_root.trim();
        if !trimmed.is_empty() {
            let ws_resolved = resolve_path_non_strict(trimmed, &cwd_canon)
                .map_err(|_| "[BLOCK] Invalid target or sandbox configuration".to_string())?;
            if !target.starts_with(&ws_resolved) {
                return Err("[BLOCK] Target is outside NINEROUTER_WORKSPACE_ROOT.".to_string());
            }
        }
    }

    for default_forb in DEFAULT_FORBIDDEN_DIRS {
        if let Ok(f_resolved) = resolve_path_non_strict(default_forb, &cwd_canon) {
            if target.starts_with(&f_resolved) {
                return Err("[BLOCK] Target is in a forbidden directory.".to_string());
            }
        }
    }

    if sandbox_cfg.enabled {
        let allowed_resolved: Vec<PathBuf> = sandbox_cfg
            .allowed_workspaces
            .iter()
            .map(|p| resolve_path_non_strict(p, &cwd_canon))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "[BLOCK] Invalid target or sandbox configuration".to_string())?;
        if !target.starts_with(&cwd_canon)
            && !allowed_resolved.iter().any(|p| target.starts_with(p))
        {
            return Err("[BLOCK] Invalid target or sandbox configuration".to_string());
        }
        for forbidden in &sandbox_cfg.forbidden_directories {
            let f_resolved = resolve_path_non_strict(forbidden, &cwd_canon)
                .map_err(|_| "[BLOCK] Invalid target or sandbox configuration".to_string())?;
            if target.starts_with(&f_resolved) {
                return Err("[BLOCK] Target is in a forbidden directory.".to_string());
            }
        }
        if !allowed_resolved.is_empty()
            && !allowed_resolved.iter().any(|p| target.starts_with(p))
        {
            return Err("[BLOCK] Target is outside configured allowed workspaces.".to_string());
        }
    }

    let target_str = target.to_string_lossy();
    let filename = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    if filename.eq_ignore_ascii_case(".vault-key")
        || target_str.to_ascii_lowercase().contains(".vault-key")
    {
        return Err("[BLOCK] .vault-key is strictly protected and cannot be modified.".to_string());
    }
    if is_protected_config(&filename)
        && env::var("GEMINI_ALLOW_PROTECTED_CONFIG").ok().as_deref() != Some("1")
    {
        return Err("[BLOCK] Protected config requires explicit authorization.".to_string());
    }

    let mut texts = vec![
        target_str.into_owned(),
        action.to_string(),
        cwd_canon.to_string_lossy().into_owned(),
    ];
    collect_text_values(tool_input, &mut texts);
    let combined = texts.join("\n");
    if let Some(label) = scan_secrets_in_text(&combined) {
        return Err(format!(
            "[BLOCK] Potential {} detected. Do not write secrets to code.",
            label
        ));
    }

    Ok(())
}

fn extract_tool_and_input(payload: &JsonValue) -> (String, Option<&JsonValue>) {
    let tool = payload
        .get("tool_name")
        .or_else(|| payload.get("toolName"))
        .or_else(|| payload.get("toolCall").and_then(|c| c.get("name")))
        .or_else(|| payload.get("tool_call").and_then(|c| c.get("name")))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw_input = payload
        .get("tool_input")
        .or_else(|| payload.get("args"))
        .or_else(|| payload.get("toolCall").and_then(|c| c.get("args")))
        .or_else(|| payload.get("tool_call").and_then(|c| c.get("args")));
    (tool, raw_input)
}

fn run() -> i32 {
    if env::args().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return 0;
    }

    let raw = match read_stdin_bounded() {
        Ok(s) => s,
        Err(msg) => {
            log_block("guard", "stdin_error", msg);
            eprintln!("[GUARD] {}; denying.", msg);
            return 2;
        }
    };

    let payload = if raw.trim().is_empty() {
        JsonValue::Object(Vec::new())
    } else {
        match json::parse(&raw) {
            Ok(v @ JsonValue::Object(_)) => v,
            _ => {
                log_block("guard", "unparseable_payload", "");
                eprintln!("[GUARD] Unparseable PreToolUse payload; denying.");
                return 2;
            }
        }
    };

    let (tool, raw_input) = extract_tool_and_input(&payload);

    let tool_input = match raw_input {
        Some(v @ JsonValue::Object(_)) => v.clone(),
        _ => {
            if write_action_for(&tool).is_some() {
                log_block(&tool, "missing_write_target", "");
                eprintln!("[GUARD BLOCK: Missing write target.]");
                return 2;
            }
            JsonValue::Object(Vec::new())
        }
    };

    let cwd_fallback = env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/tmp".to_string());
    let cwd_raw = payload
        .get("cwd")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&cwd_fallback);
    let cwd_path = PathBuf::from(expand_home_and_vars(cwd_raw));

    let session_id = payload
        .get("session_id")
        .or_else(|| payload.get("conversation_id"))
        .or_else(|| payload.get("conversationId"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let command = extract_command(&tool_input);
    if !command.is_empty() {
        if let Some(hit) = detect_hardline_command(&command) {
            let log_tool = if tool.is_empty() { "Bash" } else { &tool };
            log_block(log_tool, &format!("hardline:{}", hit), &command);
            eprintln!(
                "[GUARD BLOCK: Destructive command '{}' blocked by Destructive Action Guard]",
                hit
            );
            return 2;
        }
        let (bash_res, _, bash_mutating) = check_bash_locked_test_mutation(session_id, &command, &cwd_path);
        if let Err(reason) = bash_res {
            let log_tool = if tool.is_empty() { "Bash" } else { &tool };
            log_block(log_tool, "locked_red_first", &command);
            eprintln!("[GUARD BLOCK: {}]", reason);
            return 2;
        }
        if bash_mutating
            && !session_id.is_empty()
            && !is_override_active()
            && env::var("DISABLE_LOOP_GUARD").ok().as_deref() != Some("1")
        {
            let st = read_parsed_loop_state(session_id);
            if st.zero_progress.auto_stopped || st.zero_progress.turns >= 3 {
                let rb = attempt_auto_rollback(session_id, &cwd_path);
                let msg = format!(
                    "Zero-progress 3-turn limit reached (turns={}): blocking mutating shell command. {}",
                    st.zero_progress.turns, rb
                );
                let log_tool = if tool.is_empty() { "Bash" } else { &tool };
                log_block(log_tool, "zero_progress_stop", &msg);
                eprintln!("[GUARD BLOCK: {}]", msg);
                return 2;
            }
        }
    }

    if !session_id.is_empty()
        && !tool.is_empty()
        && env::var("DISABLE_LOOP_GUARD").ok().as_deref() != Some("1")
    {
        let (lg_status, lg_msg) = check_and_record_loop_guard(session_id, &tool, &tool_input);
        if lg_status == "block" {
            let full_msg = if lg_msg.starts_with("Zero-progress") {
                let rb = attempt_auto_rollback(session_id, &cwd_path);
                format!("{} {}", lg_msg, rb)
            } else {
                lg_msg
            };
            log_block(&tool, "loop_guard", &full_msg);
            eprintln!("[GUARD BLOCK: {}]", full_msg);
            return 2;
        }
        if lg_status == "warn" && !lg_msg.is_empty() {
            eprintln!("[LOOP GUARD WARN]: {}", lg_msg);
        }
    }

    let file_paths = extract_write_targets(&tool, &tool_input);
    for fp in &file_paths {
        if fp.to_ascii_lowercase().contains(".vault-key") {
            log_block(&tool, "vault_key_access", fp);
            eprintln!("[GUARD BLOCK: Access to .vault-key is forbidden]");
            return 2;
        }
    }

    let Some(action) = write_action_for(&tool) else {
        return 0;
    };
    if is_passthrough_tool(&tool) {
        return 0;
    }

    if file_paths.is_empty() {
        log_block(&tool, "missing_write_target", "");
        eprintln!("[GUARD BLOCK: Missing write target.]");
        return 2;
    }

    if !session_id.is_empty() {
        if let Some(hit) = find_locked_test_hit(session_id, &file_paths, &cwd_path) {
            let reason = format!(
                "Locked Red-First: test file '{}' is read-only until failing tests pass. Set NINEROUTER_OVERRIDE=1 or NINEROUTER_LOCKED_RED_FIRST=0 to override.",
                hit
            );
            log_block(&tool, "locked_red_first", &hit);
            eprintln!("[GUARD BLOCK: {}]", reason);
            return 2;
        }
    }
    if let Err(reason) = check_test_weakening_for_tool(&tool, &tool_input, &file_paths, &cwd_path) {
        log_block(&tool, "locked_red_first_weakening", &reason);
        eprintln!("[GUARD BLOCK: {}]", reason);
        return 2;
    }

    let root = env::var("GEMINI_SYSTEM_ROOT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
            PathBuf::from(home).join(".gemini")
        });

    for fp in &file_paths {
        if let Err(reason) = evaluate_pre_edit(&root, fp, action, cwd_raw, &tool_input) {
            log_block(&tool, &reason, fp);
            eprintln!("[GUARD BLOCK: {}]", reason);
            return 2;
        }
    }
    0
}

fn main() {
    let code = std::panic::catch_unwind(run).unwrap_or(2);
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_board_hook::activity::loop_state_path;

    #[test]
    fn test_normalize_and_hardline_evasions() {
        assert_eq!(
            detect_hardline_command("$'\\x72\\x6d' -rf /"),
            Some("rm -rf root/wildcard")
        );
        assert_eq!(
            detect_hardline_command("r\\m -fr /*"),
            Some("rm -fr root/wildcard")
        );
        assert_eq!(
            detect_hardline_command("\u{ff52}\u{ff4d} -rf /"),
            Some("rm -rf root/wildcard")
        );
        assert_eq!(
            detect_hardline_command("rm${IFS}-rf${IFS}/"),
            Some("rm -rf root/wildcard")
        );
        assert_eq!(
            detect_hardline_command("dd if=/dev/zero of=/dev/sda"),
            Some("raw disk wipe via dd")
        );
        assert_eq!(
            detect_hardline_command("mkfs.ext4 /dev/sda1"),
            Some("filesystem format")
        );
        assert_eq!(
            detect_hardline_command(":(){ :|:& };:"),
            Some("fork bomb")
        );
        assert_eq!(
            detect_hardline_command("sudo shutdown -h now"),
            Some("host power control")
        );
        assert_eq!(detect_hardline_command("echo hello && ls -la"), None);
        assert_eq!(detect_hardline_command("rm -rf ./tmp/build"), None);
    }

    #[test]
    fn test_secret_scanner_patterns() {
        let gh = concat!("ghp_", "0123456789abcdefghijklmnopqrstuvwxyz");
        assert_eq!(scan_secrets_in_text(gh), Some("GitHub PAT"));
        let aws = concat!("AKIA", "0123456789ABCDEF");
        assert_eq!(scan_secrets_in_text(aws), Some("AWS Access Key ID"));
        let pk = concat!("-----BEGIN RSA ", "PRIVATE KEY-----");
        assert_eq!(scan_secrets_in_text(pk), Some("Private Key"));
        let kv = concat!("tok", "en = \"super_secret_value_123\"");
        assert_eq!(scan_secrets_in_text(kv), Some("Secret/Token"));
        assert_eq!(scan_secrets_in_text("const ok = 'hello';"), None);
    }

    #[test]
    fn test_utf8_and_dangling_symlink_resolution() {
        assert_eq!(detect_hardline_command("echo $'\\đ' $'\\ệ'"), None);
        let expanded = expand_home_and_vars("$HOME/Dự_án/tệp.txt");
        assert!(expanded.ends_with("/Dự_án/tệp.txt"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let base = env::temp_dir().join(format!("9router_pretool_sym_{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            let ws = base.join("ws");
            let outside = base.join("outside");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            let dangling = ws.join("escape-file");
            symlink(outside.join("nonexistent.txt"), &dangling).unwrap();
            let resolved = resolve_path_non_strict(dangling.to_str().unwrap(), &ws).unwrap();
            let outside_canon = fs::canonicalize(&outside).unwrap();
            assert_eq!(resolved, outside_canon.join("nonexistent.txt"));

            let dotdot = ws.join("nonexistent/../escape-file");
            let resolved2 = resolve_path_non_strict(dotdot.to_str().unwrap(), &ws).unwrap();
            assert_eq!(resolved2, outside_canon.join("nonexistent.txt"));
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn test_resolve_path_non_strict_new_file() {
        let tmp = env::temp_dir().join(format!("9router_ptg_path_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let canon_tmp = fs::canonicalize(&tmp).unwrap();
        let resolved = resolve_path_non_strict("newdir/sub/file.txt", &canon_tmp).unwrap();
        assert_eq!(resolved, canon_tmp.join("newdir").join("sub").join("file.txt"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_ptg01_hardline_evasions_leading_ws_newline_sudo_trailing_sep() {
        assert_eq!(
            detect_hardline_command(" shutdown -h now"),
            Some("host power control")
        );
        assert_eq!(
            detect_hardline_command(" mkfs.ext4 /dev/sda"),
            Some("filesystem format")
        );
        assert_eq!(
            detect_hardline_command(" kill -9 -1"),
            Some("kill all processes")
        );
        assert_eq!(
            detect_hardline_command("echo ok\nshutdown -h now"),
            Some("host power control")
        );
        assert_eq!(
            detect_hardline_command("sudo mkfs.ext4 /dev/sda"),
            Some("filesystem format")
        );
        assert_eq!(
            detect_hardline_command("sudo kill -9 -1"),
            Some("kill all processes")
        );
        assert_eq!(
            detect_hardline_command("sudo rm -rf /"),
            Some("rm -rf root/wildcard")
        );
        assert_eq!(
            detect_hardline_command("rm -rf /;"),
            Some("rm -rf root/wildcard")
        );
        assert_eq!(
            detect_hardline_command("rm -rf /&"),
            Some("rm -rf root/wildcard")
        );
        assert_eq!(
            detect_hardline_command("rm -rf /|"),
            Some("rm -rf root/wildcard")
        );
    }

    #[test]
    fn test_ptg02_gemini_payload_and_tools() {
        assert_eq!(write_action_for("replace"), Some("replace"));
        assert_eq!(write_action_for("write_file"), Some("create"));
        assert_eq!(write_action_for("edit_file"), Some("replace"));
        assert_eq!(write_action_for("replace_file_content"), Some("replace"));
        assert_eq!(
            write_action_for("multi_replace_file_content"),
            Some("multi_replace")
        );

        let p1 = json::parse(r#"{"toolName":"replace","args":{"file_path":"a.js"}}"#).unwrap();
        let (t1, i1) = extract_tool_and_input(&p1);
        assert_eq!(t1, "replace");
        assert_eq!(
            i1.and_then(|v| v.get("file_path")).and_then(|v| v.as_str()),
            Some("a.js")
        );

        let p2 = json::parse(r#"{"toolCall":{"name":"write_file","args":{"file_path":"b.js"}}}"#)
            .unwrap();
        let (t2, i2) = extract_tool_and_input(&p2);
        assert_eq!(t2, "write_file");
        assert_eq!(
            i2.and_then(|v| v.get("file_path")).and_then(|v| v.as_str()),
            Some("b.js")
        );

        let p3 = json::parse(r#"{"tool_call":{"name":"edit_file","args":{"file_path":"c.js"}}}"#)
            .unwrap();
        let (t3, i3) = extract_tool_and_input(&p3);
        assert_eq!(t3, "edit_file");
        assert_eq!(
            i3.and_then(|v| v.get("file_path")).and_then(|v| v.as_str()),
            Some("c.js")
        );
    }

    #[test]
    fn test_ptg04_prefixed_kv_stripe_case_pem_headers() {
        let p1 = concat!("db_pass", "word = 'super_secret_value'");
        assert_eq!(scan_secrets_in_text(p1), Some("Secret/Token"));
        let p2 = concat!("app_sec", "ret: \"my_secret_value_1\"");
        assert_eq!(scan_secrets_in_text(p2), Some("Secret/Token"));
        let p3 = concat!("auth_tok", "en = 'tok_value_123456'");
        assert_eq!(scan_secrets_in_text(p3), Some("Secret/Token"));
        let p4 = concat!("my_api_", "key = 'abcdefghijklmnopqrstuvwx'");
        assert_eq!(scan_secrets_in_text(p4), Some("API Key"));
        let stripe_upper = concat!("SK_LIVE_", "0123456789abcdefghij");
        assert_eq!(scan_secrets_in_text(stripe_upper), Some("Stripe Key"));
        let openssh_lower = concat!("-----begin openssh ", "private key-----");
        assert_eq!(scan_secrets_in_text(openssh_lower), Some("Private Key"));
        let dsa_pem = concat!("-----BEGIN DSA ", "PRIVATE KEY-----");
        assert_eq!(scan_secrets_in_text(dsa_pem), Some("Private Key"));
        let enc_pem = concat!("-----BEGIN ENCRYPTED ", "PRIVATE KEY-----");
        assert_eq!(scan_secrets_in_text(enc_pem), Some("Private Key"));
    }

    #[test]
    fn test_ptg05_symlink_loop_fails_closed() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let base = env::temp_dir().join(format!("9router_ptg_loop_{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(&base).unwrap();
            let a = base.join("a");
            let b = base.join("b");
            symlink(&b, &a).unwrap();
            symlink(&a, &b).unwrap();
            let res = resolve_path_non_strict(a.to_str().unwrap(), &base);
            assert!(res.is_err());
            let _ = fs::remove_dir_all(&base);
        }
    }

    static LOOP_GUARD_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn test_loop_guard_doom_and_verify_reset() {
        let _guard = LOOP_GUARD_ENV_LOCK.lock().unwrap();
        let tmp = env::temp_dir().join(format!("9router_ptg_lg_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        env::set_var("LOOP_GUARD_STATE_DIR", &tmp);
        let sid = format!("test-sess-{}", std::process::id());
        let input = JsonValue::obj(vec![("file_path", JsonValue::str_val("a.txt"))]);
        assert_eq!(check_and_record_loop_guard(&sid, "Edit", &input).0, "ok");
        assert_eq!(check_and_record_loop_guard(&sid, "Edit", &input).0, "ok");
        assert_eq!(check_and_record_loop_guard(&sid, "Edit", &input).0, "warn");
        assert_eq!(check_and_record_loop_guard(&sid, "Edit", &input).0, "block");

        let bash_verify = JsonValue::obj(vec![("command", JsonValue::str_val("cargo test"))]);
        assert_eq!(
            check_and_record_loop_guard(&sid, "Bash", &bash_verify).0,
            "ok"
        );
        env::remove_var("LOOP_GUARD_STATE_DIR");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_loop_guard_error_strikes_warn_and_cmd_run_reset() {
        let _guard = LOOP_GUARD_ENV_LOCK.lock().unwrap();
        let tmp = env::temp_dir().join(format!("9router_ptg_err_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        env::set_var("LOOP_GUARD_STATE_DIR", &tmp);

        let sid = format!("test-err-sess-{}", std::process::id());
        let err = "error[E0308]: mismatched types";
        agent_board_hook::activity::record_error_strike(&sid, err);
        agent_board_hook::activity::record_error_strike(&sid, err);

        let edit1 = JsonValue::obj(vec![("file_path", JsonValue::str_val("f1.rs"))]);
        let (st2, msg2) = check_and_record_loop_guard(&sid, "Edit", &edit1);
        assert_eq!(st2, "warn");
        assert!(msg2.contains("read definitions and callers"));

        agent_board_hook::activity::record_error_strike(&sid, err);
        let edit2 = JsonValue::obj(vec![("file_path", JsonValue::str_val("f2.rs"))]);
        let (st3, msg3) = check_and_record_loop_guard(&sid, "Edit", &edit2);
        assert_eq!(st3, "warn");
        assert!(msg3.contains("fs_undo"));

        let cmd_verify = JsonValue::obj(vec![("cmd", JsonValue::str_val("cargo test"))]);
        assert_eq!(
            check_and_record_loop_guard(&sid, "mcp__agent-board__cmd_run", &cmd_verify).0,
            "ok"
        );
        let raw = fs::read_to_string(loop_state_path(&sid)).unwrap();
        let parsed = json::parse(&raw).unwrap();
        assert_eq!(
            parsed
                .get("edit_streaks")
                .and_then(|v| v.as_object())
                .map(|o| o.len()),
            Some(0)
        );

        env::remove_var("LOOP_GUARD_STATE_DIR");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_locked_red_first_test_weakening_and_zero_progress_block() {
        let _guard = LOOP_GUARD_ENV_LOCK.lock().unwrap();
        let tmp = env::temp_dir().join(format!("9router_ptg_rf_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("tests")).unwrap();
        env::set_var("LOOP_GUARD_STATE_DIR", &tmp);

        let test_file = tmp.join("tests/sample.test.js");
        fs::write(&test_file, "it('works', () => { expect(1).toBe(2); });\n").unwrap();

        let sid = format!("test-rf-sess-{}", std::process::id());
        agent_board_hook::activity::mark_session_edit(
            &sid,
            &[test_file.to_string_lossy().into_owned()],
            &tmp,
            Some("cp_alpha"),
        );
        agent_board_hook::activity::record_verify_outcome(
            &sid,
            "npx vitest run tests/sample.test.js",
            &tmp,
            false,
            "FAIL tests/sample.test.js expected 2",
            false,
        );

        let bash_mutate = format!("sed -i 's/2/1/' {}", test_file.display());
        let bash_hit = check_bash_locked_test_mutation(&sid, &bash_mutate, &tmp);
        assert!(bash_hit.0.is_err());

        let bash_run_test = format!("npx vitest run {}", test_file.display());
        assert!(check_bash_locked_test_mutation(&sid, &bash_run_test, &tmp).0.is_ok());

        let weaken_edit = JsonValue::obj(vec![
            ("file_path", JsonValue::str_val(&*test_file.to_string_lossy())),
            ("old_string", JsonValue::str_val("it('works', () => {")),
            ("new_string", JsonValue::str_val("it.skip('works', () => {")),
        ]);
        let weaken_res = check_test_weakening_for_tool(
            "Edit",
            &weaken_edit,
            &[test_file.to_string_lossy().into_owned()],
            &tmp,
        );
        assert!(weaken_res.is_err());

        agent_board_hook::activity::record_verify_outcome(&sid, "npm test", &tmp, false, "fail 2", false);
        let fail3 = agent_board_hook::activity::record_verify_outcome(&sid, "npm test", &tmp, false, "fail 3", false);
        assert!(fail3.auto_stopped);

        let src_edit = JsonValue::obj(vec![("file_path", JsonValue::str_val("src/app.js"))]);
        let (st_block, msg_block) = check_and_record_loop_guard(&sid, "Edit", &src_edit);
        assert_eq!(st_block, "block");
        assert!(msg_block.contains("Zero-progress 3-turn limit"));
        let rb_msg = attempt_auto_rollback(&sid, &tmp);
        assert!(rb_msg.contains("fs_undo") || rb_msg.contains("shadow.restore"));
        assert!(rb_msg.contains("cp_alpha"));

        env::remove_var("LOOP_GUARD_STATE_DIR");
        let _ = fs::remove_dir_all(&tmp);
    }
}
