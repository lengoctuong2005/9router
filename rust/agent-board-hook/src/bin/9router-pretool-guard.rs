use std::collections::BTreeMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, IsTerminal, Read};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use agent_board_hook::activity::{redact_text, utc_now_iso, write_activity_entry};
use agent_board_hook::json::{self, JsonValue};
use agent_board_hook::sha256::Sha256;

const VERSION: &str = "9router-pretool-guard 0.1.0";
const MAX_STDIN_BYTES: usize = 4 * 1024 * 1024;
const STDIN_TIMEOUT_MS: u64 = 200;
const CMD_PARSER_MAX_CHARS: usize = 128_000;
const MAX_WINDOW: usize = 20;
const DOOM_WARN_THRESHOLD: usize = 3;
const DOOM_BLOCK_THRESHOLD: usize = 4;
const EDIT_THRASH_THRESHOLD: usize = 4;

fn write_action_for(tool: &str) -> Option<&'static str> {
    match tool {
        "Edit" | "edit_file" | "replace" | "replace_file_content" => Some("replace"),
        "MultiEdit" | "multi_replace_file_content" | "NotebookEdit" => Some("multi_replace"),
        "Write" | "write_file" | "write_to_file" => Some("create"),
        _ => None,
    }
}

fn is_passthrough_tool(tool: &str) -> bool {
    matches!(
        tool,
        "Read"
            | "read_file"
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

fn loop_state_path(session_id: &str) -> PathBuf {
    let base = env::var("LOOP_GUARD_STATE_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir);
    let sid = sha256_hex_prefix(session_id.as_bytes(), 16);
    base.join(format!("ag_loop_guard_{}.json", sid))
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
    String::new()
}

fn is_verify_command(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    let single_words = [
        "pytest",
        "unittest",
        "py_compile",
        "run_all_tests",
        "vitest",
        "jest",
        "ruff",
        "mypy",
    ];
    let bytes = lower.as_bytes();
    for w in single_words {
        let wb = w.as_bytes();
        for i in 0..bytes.len() {
            if (i == 0 || !is_word_byte(bytes[i - 1]))
                && bytes[i..].starts_with(wb)
                && (i + wb.len() == bytes.len() || !is_word_byte(bytes[i + wb.len()]))
            {
                return true;
            }
        }
    }
    let pairs = [
        ("npm", "test"),
        ("pnpm", "test"),
        ("yarn", "test"),
        ("cargo", "test"),
        ("go", "test"),
        ("node", "--test"),
        ("tsc", "--noemit"),
    ];
    for (p1, p2) in pairs {
        let b1 = p1.as_bytes();
        let b2 = p2.as_bytes();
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
    }
    false
}

fn check_and_record_loop_guard(
    session_id: &str,
    tool_name: &str,
    tool_input: &JsonValue,
) -> (&'static str, String) {
    if session_id.is_empty() || tool_name.is_empty() {
        return ("ok", String::new());
    }
    let path = loop_state_path(session_id);
    let parsed = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| json::parse(&raw).ok())
        .filter(|v| matches!(v, JsonValue::Object(_)));

    let mut window: Vec<String> = parsed
        .as_ref()
        .and_then(|p| p.get("window"))
        .and_then(|w| w.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let mut edit_streaks: BTreeMap<String, i64> = parsed
        .as_ref()
        .and_then(|p| p.get("edit_streaks"))
        .and_then(|e| e.as_object())
        .map(|entries| {
            entries
                .iter()
                .filter_map(|(k, v)| v.as_i64().map(|n| (k.clone(), n)))
                .collect()
        })
        .unwrap_or_default();

    let fp = fingerprint_tool_call(tool_name, tool_input);
    window.push(fp.clone());
    if window.len() > MAX_WINDOW {
        let excess = window.len() - MAX_WINDOW;
        window.drain(..excess);
    }

    let repeats = window.iter().filter(|x| *x == &fp).count();
    let mut status = "ok";
    let mut message = String::new();
    if repeats >= DOOM_BLOCK_THRESHOLD {
        status = "block";
        message = format!(
            "Doom-loop blocked: '{}' called {} identical times in last {} calls. Change arguments or diagnose root cause before retrying.",
            tool_name,
            repeats,
            window.len()
        );
    } else if repeats >= DOOM_WARN_THRESHOLD {
        status = "warn";
        message = format!(
            "Doom-loop warning: '{}' repeated {} identical times. Re-verify assumptions before repeating again.",
            tool_name, repeats
        );
    }

    if write_action_for(tool_name).is_some() {
        let target = extract_target_file_for_loop(tool_input);
        if !target.is_empty() {
            let streak = edit_streaks.get(&target).copied().unwrap_or(0) + 1;
            edit_streaks.insert(target.clone(), streak);
            if streak as usize >= EDIT_THRASH_THRESHOLD && status == "ok" {
                status = "warn";
                message = format!(
                    "Edit-thrash warning: '{}' edited {} consecutive times without a verification run. Run a syntax or test check before editing again.",
                    target, streak
                );
            }
        }
    } else if matches!(tool_name, "Bash" | "run_command" | "run_shell_command") {
        let cmd = extract_command(tool_input);
        if is_verify_command(&cmd) {
            edit_streaks.clear();
        }
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let out_obj = JsonValue::obj(vec![
        (
            "window",
            JsonValue::Array(window.into_iter().map(JsonValue::String).collect()),
        ),
        (
            "edit_streaks",
            JsonValue::Object(
                edit_streaks
                    .into_iter()
                    .map(|(k, v)| (k, JsonValue::int(v)))
                    .collect(),
            ),
        ),
        (
            "error_strikes",
            parsed
                .as_ref()
                .and_then(|p| p.get("error_strikes"))
                .cloned()
                .unwrap_or_else(|| JsonValue::Object(Vec::new())),
        ),
        ("updated_at", JsonValue::int(now_secs)),
    ]);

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
        .create(true)
        .truncate(true)
        .custom_flags(libc_nofollow_flag())
        .mode(0o600)
        .open(&tmp)
    {
        use std::io::Write;
        if file.write_all(out_obj.serialize().as_bytes()).is_ok() {
            let _ = fs::rename(&tmp, &path);
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        } else {
            let _ = fs::remove_file(&tmp);
        }
    }

    (status, message)
}

#[cfg(target_os = "linux")]
fn libc_nofollow_flag() -> i32 {
    0o400000
}

#[cfg(not(target_os = "linux"))]
fn libc_nofollow_flag() -> i32 {
    0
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

        if let Some(hit) = match_kv_secret(bytes, i) {
            return Some(hit);
        }
    }
    let _ = is_hex(b'0');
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

fn extract_write_target(tool: &str, tool_input: &JsonValue) -> String {
    if tool == "NotebookEdit" {
        return tool_input
            .get("notebook_path")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("")
            .to_string();
    }
    for key in ["file_path", "TargetFile", "Path", "path"] {
        if let Some(s) = tool_input.get(key).and_then(|v| v.as_str()) {
            if !s.trim().is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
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
    if filename == ".vault-key" || target_str.contains(".vault-key") {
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
    }

    let session_id = payload
        .get("session_id")
        .or_else(|| payload.get("conversation_id"))
        .or_else(|| payload.get("conversationId"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !session_id.is_empty()
        && !tool.is_empty()
        && env::var("DISABLE_LOOP_GUARD").ok().as_deref() != Some("1")
    {
        let (lg_status, lg_msg) = check_and_record_loop_guard(session_id, &tool, &tool_input);
        if lg_status == "block" {
            log_block(&tool, "loop_guard", &lg_msg);
            eprintln!("[GUARD BLOCK: {}]", lg_msg);
            return 2;
        }
        if lg_status == "warn" && !lg_msg.is_empty() {
            eprintln!("[LOOP GUARD WARN]: {}", lg_msg);
        }
    }

    let file_path = extract_write_target(&tool, &tool_input);
    if file_path.contains(".vault-key") {
        log_block(&tool, "vault_key_access", &file_path);
        eprintln!("[GUARD BLOCK: Access to .vault-key is forbidden]");
        return 2;
    }

    let Some(action) = write_action_for(&tool) else {
        return 0;
    };
    if is_passthrough_tool(&tool) {
        return 0;
    }

    if file_path.is_empty() {
        log_block(&tool, "missing_write_target", "");
        eprintln!("[GUARD BLOCK: Missing write target.]");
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

    let cwd_fallback = env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/tmp".to_string());
    let cwd_raw = payload
        .get("cwd")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&cwd_fallback);

    match evaluate_pre_edit(&root, &file_path, action, cwd_raw, &tool_input) {
        Ok(()) => 0,
        Err(reason) => {
            log_block(&tool, &reason, &file_path);
            eprintln!("[GUARD BLOCK: {}]", reason);
            2
        }
    }
}

fn main() {
    let code = std::panic::catch_unwind(run).unwrap_or(2);
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn test_loop_guard_doom_and_verify_reset() {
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
        let _ = fs::remove_dir_all(&tmp);
    }
}
