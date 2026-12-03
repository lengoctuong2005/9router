use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use agent_board_hook::activity::{
    mark_session_edit, reset_zero_progress_for_user_prompt, utc_now_iso,
};
use agent_board_hook::cas::is_chronos_enabled;
use agent_board_hook::http::{post_api, request_api};
use agent_board_hook::json::{self, JsonValue};
use agent_board_hook::sha256::Sha256;
use agent_board_hook::shell::{classify_shell_effect, extract_shell_command, extract_tool_targets};

const MAX_HASH_BYTES: u64 = 5 * 1024 * 1024;
const TOTAL_BUDGET_MS: u64 = 380;
const VERSION: &str = "9router-agent-hook 0.1.0";

fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

fn truncate_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn strip_tag_block(input: &str, open_tag: &str, close_tag: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;
    while pos < input.len() {
        if let Some(rel_start) = lower[pos..].find(open_tag) {
            let start = pos + rel_start;
            out.push_str(&input[pos..start]);
            if let Some(rel_end) = lower[start + open_tag.len()..].find(close_tag) {
                pos = start + open_tag.len() + rel_end + close_tag.len();
            } else {
                break;
            }
        } else {
            out.push_str(&input[pos..]);
            break;
        }
    }
    out
}

fn strip_system_noise(raw: &str) -> String {
    let s1 = strip_tag_block(raw, "<system-reminder>", "</system-reminder>");
    let s2 = strip_tag_block(&s1, "<local-command-caveat>", "</local-command-caveat>");
    let s3 = strip_tag_block(&s2, "<task-notification>", "</task-notification>");
    let s4 = strip_tag_block(&s3, "<command-name>", "</command-name>");
    s4.trim().to_string()
}

fn resolve_prompt_spool_paths() -> (PathBuf, PathBuf) {
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    let base = PathBuf::from(home).join(".9router");
    let spool = env::var("NINEROUTER_PROMPT_SPOOL_PATH")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| base.join("prompt-spool.jsonl"));
    let disabled = env::var("NINEROUTER_PROMPT_DISABLED_PATH")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| base.join("prompt-vault.disabled"));
    (spool, disabled)
}

fn is_tok_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/' | b'+' | b'=')
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn redact_pem_blocks(input: &str) -> String {
    let mut s = input.to_string();
    loop {
        let lower = s.to_ascii_lowercase();
        let Some(start) = lower.find("-----begin ") else { break };
        let Some(hdr_end_rel) = lower[start..].find("private key-----") else { break };
        let after_hdr = start + hdr_end_rel + "private key-----".len();
        let end = if let Some(end_rel) = lower[after_hdr..].find("-----end ") {
            let end_start = after_hdr + end_rel;
            if let Some(tail_rel) = lower[end_start..].find("private key-----") {
                end_start + tail_rel + "private key-----".len()
            } else {
                s.len()
            }
        } else {
            s.len()
        };
        let mut next = String::with_capacity(s.len());
        next.push_str(&s[..start]);
        next.push_str("[REDACTED]");
        next.push_str(&s[end..]);
        s = next;
    }
    s
}

fn redact_prompt_secrets(input: &str) -> String {
    let stage1 = redact_pem_blocks(input);
    let bytes = stage1.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        let rem = &stage1[i..];

        if i + 7 <= len
            && bytes[i..i + 7].eq_ignore_ascii_case(b"bearer ")
            && (i == 0 || !is_word_byte(bytes[i - 1]))
        {
            let mut k = i + 7;
            while k < len && (bytes[k] == b' ' || bytes[k] == b'\t') {
                k += 1;
            }
            let val_start = k;
            while k < len && is_tok_byte(bytes[k]) {
                k += 1;
            }
            if k - val_start >= 8 {
                out.push_str("Bearer [REDACTED]");
                i = k;
                continue;
            }
        }

        if (i == 0 || !is_word_byte(bytes[i - 1])) && rem.starts_with("eyJ") {
            let mut k = i;
            let mut dots = 0;
            while k < len && (bytes[k].is_ascii_alphanumeric() || matches!(bytes[k], b'_' | b'-' | b'.')) {
                if bytes[k] == b'.' {
                    dots += 1;
                }
                k += 1;
            }
            if dots >= 2 && k - i >= 30 {
                out.push_str("[REDACTED]");
                i = k;
                continue;
            }
        }

        if i == 0 || !is_word_byte(bytes[i - 1]) {
            let matched_prefix = if rem.starts_with("github_pat_") {
                Some(("github_pat_", 16usize))
            } else if rem.starts_with("sk-ant-") {
                Some(("sk-ant-", 16usize))
            } else if rem.starts_with("sk_live_") || rem.starts_with("sk_test_") || rem.starts_with("rk_live_") {
                Some((&rem[..8], 16usize))
            } else if rem.starts_with("sk-") {
                Some(("sk-", 12usize))
            } else if rem.len() >= 4
                && bytes[i] == b'g'
                && bytes[i + 1] == b'h'
                && matches!(bytes[i + 2], b'p' | b'o' | b'u' | b's' | b'r')
                && bytes[i + 3] == b'_'
            {
                Some((&rem[..4], 16usize))
            } else if rem.starts_with("AIza") {
                Some(("AIza", 20usize))
            } else if rem.starts_with("AKIA") {
                Some(("AKIA", 16usize))
            } else {
                None
            };

            if let Some((pref, min_tail)) = matched_prefix {
                let mut k = i + pref.len();
                while k < len && (bytes[k].is_ascii_alphanumeric() || bytes[k] == b'_' || bytes[k] == b'-') {
                    k += 1;
                }
                if k - (i + pref.len()) >= min_tail {
                    out.push_str("[REDACTED]");
                    i = k;
                    continue;
                }
            }
        }

        if i == 0 || !is_word_byte(bytes[i - 1]) {
            let mut w_end = i;
            while w_end < len && is_word_byte(bytes[w_end]) {
                w_end += 1;
            }
            if w_end > i {
                let key_lower = stage1[i..w_end].to_ascii_lowercase();
                let is_secret_key = key_lower.ends_with("password")
                    || key_lower.ends_with("passwd")
                    || key_lower.ends_with("secret")
                    || key_lower.ends_with("token")
                    || key_lower.ends_with("api_key")
                    || key_lower.ends_with("apikey");
                if is_secret_key {
                    let mut p = w_end;
                    while p < len && (bytes[p] == b' ' || bytes[p] == b'\t') {
                        p += 1;
                    }
                    if p < len && (bytes[p] == b'=' || bytes[p] == b':') {
                        let sep_end = p + 1;
                        p = sep_end;
                        while p < len && (bytes[p] == b' ' || bytes[p] == b'\t') {
                            p += 1;
                        }
                        if p < len && (bytes[p] == b'"' || bytes[p] == b'\'') {
                            let q = bytes[p];
                            let mut k = p + 1;
                            while k < len && bytes[k] != q && bytes[k] != b'\n' && bytes[k] != b'\r' {
                                if bytes[k] == b'\\' && k + 1 < len {
                                    k += 2;
                                    continue;
                                }
                                k += 1;
                            }
                            if k < len && bytes[k] == q && k - (p + 1) >= 4 {
                                out.push_str(&stage1[i..p + 1]);
                                out.push_str("[REDACTED]");
                                out.push(q as char);
                                i = k + 1;
                                continue;
                            }
                        } else {
                            let val_start = p;
                            while p < len && !bytes[p].is_ascii_whitespace() && !matches!(bytes[p], b',' | b';' | b')' | b'}' | b']') {
                                p += 1;
                            }
                            if p - val_start >= 4 && &stage1[val_start..p] != "[REDACTED]" {
                                out.push_str(&stage1[i..val_start]);
                                out.push_str("[REDACTED]");
                                i = p;
                                continue;
                            }
                        }
                    }
                }
            }
        }

        let ch = stage1[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn spool_user_prompt_to(
    spool_path: &Path,
    disabled_path: &Path,
    raw_prompt: &str,
    harness: &str,
    session_id: &str,
    workspace_path: &str,
) {
    if disabled_path.exists() {
        return;
    }
    let cleaned = strip_system_noise(raw_prompt);
    if cleaned.is_empty() {
        return;
    }
    let redacted = redact_prompt_secrets(&cleaned);
    let safe_text = truncate_bytes(&redacted, 32768);
    if safe_text.is_empty() {
        return;
    }
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let entry = JsonValue::obj(vec![
        ("sessionId", JsonValue::str_val(session_id)),
        ("client", JsonValue::str_val(harness)),
        ("workspacePath", JsonValue::str_val(truncate_chars(workspace_path, 512))),
        ("promptText", JsonValue::str_val(safe_text)),
        ("createdAt", JsonValue::int(created_at)),
    ]);
    let mut line = entry.serialize();
    line.push('\n');

    if let Some(parent) = spool_path.parent() {
        if !parent.as_os_str().is_empty() {
            if fs::create_dir_all(parent).is_err() {
                return;
            }
            #[cfg(unix)]
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    opts.mode(0o600);
    if let Ok(mut file) = opts.open(spool_path) {
        #[cfg(unix)]
        let _ = fs::set_permissions(spool_path, fs::Permissions::from_mode(0o600));
        let _ = file.write_all(line.as_bytes());
    }
}

fn spool_user_prompt(
    raw_prompt: &str,
    harness: &str,
    session_id: &str,
    project_root: &str,
    cwd: &str,
) {
    let (spool_path, disabled_path) = resolve_prompt_spool_paths();
    let workspace = if !project_root.is_empty() { project_root } else { cwd };
    spool_user_prompt_to(&spool_path, &disabled_path, raw_prompt, harness, session_id, workspace);
}

fn parse_proc_stat(stat: &str) -> Option<(String, u32)> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close <= open {
        return None;
    }
    let name = stat[open + 1..close].to_string();
    let rest = stat.get(close + 2..)?;
    let ppid = rest.split_whitespace().nth(1)?.parse::<u32>().ok()?;
    Some((name, ppid))
}

fn self_ppid() -> u32 {
    fs::read_to_string("/proc/self/stat")
        .ok()
        .and_then(|s| parse_proc_stat(&s))
        .map(|(_, ppid)| ppid)
        .unwrap_or_else(std::process::id)
}

fn agent_pid() -> u32 {
    let mut pid = self_ppid();
    for _ in 0..2 {
        let path = format!("/proc/{}/stat", pid);
        let Ok(stat) = fs::read_to_string(path) else {
            return pid;
        };
        let Some((name, parent)) = parse_proc_stat(&stat) else {
            return pid;
        };
        if !matches!(name.as_str(), "sh" | "bash" | "dash" | "zsh" | "fish") || parent <= 1 {
            return pid;
        }
        pid = parent;
    }
    pid
}

fn get_port() -> String {
    let raw = env::var("NINEROUTER_PORT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env::var("PORT").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "20128".to_string());
    let trimmed = raw.trim();
    if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        trimmed.to_string()
    } else {
        "20128".to_string()
    }
}

fn find_project_root(cwd: &str) -> String {
    if cwd.is_empty() {
        return String::new();
    }
    let cur = match fs::canonicalize(cwd) {
        Ok(p) => p,
        Err(_) => return cwd.to_string(),
    };
    for parent in cur.ancestors() {
        if parent.join(".git").exists() {
            return parent.to_string_lossy().into_owned();
        }
    }
    cur.to_string_lossy().into_owned()
}

fn read_stdin_json(deadline: Instant) -> JsonValue {
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .clamp(Duration::from_millis(20), Duration::from_millis(120));
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = String::new();
        let _ = io::stdin().take(2 * 1024 * 1024).read_to_string(&mut buf);
        let _ = tx.send(buf);
    });
    match rx.recv_timeout(remaining) {
        Ok(raw) if !raw.trim().is_empty() => match json::parse(&raw) {
            Ok(v @ JsonValue::Object(_)) => v,
            _ => JsonValue::Object(Vec::new()),
        },
        _ => JsonValue::Object(Vec::new()),
    }
}

fn compute_sha256(raw_path: &str, cwd: &str) -> Option<String> {
    if raw_path.is_empty() {
        return None;
    }
    let p = Path::new(raw_path);
    let full = if !p.is_absolute() && !cwd.is_empty() {
        Path::new(cwd).join(p)
    } else {
        p.to_path_buf()
    };
    let meta = fs::metadata(&full).ok()?;
    if !meta.is_file() || meta.len() > MAX_HASH_BYTES {
        return None;
    }
    let mut file = File::open(&full).ok()?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(h.finalize_hex())
}

fn format_other_agents(agents: Option<&JsonValue>, current_session_id: &str) -> String {
    let Some(items) = agents.and_then(|v| v.as_array()) else {
        return String::new();
    };
    let mut lines = Vec::new();
    for item in items {
        if !matches!(item, JsonValue::Object(_)) {
            continue;
        }
        let sid_raw = item
            .get("session_id")
            .or_else(|| item.get("sessionId"))
            .map(|v| v.to_string_value())
            .unwrap_or_default();
        let sid = sid_raw.trim();
        if sid.is_empty() || sid == current_session_id {
            continue;
        }
        let status = item
            .get("status")
            .map(|v| v.to_string_value())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "active".to_string());
        if status == "done" || status == "stale" {
            continue;
        }
        let harness = item
            .get("harness")
            .map(|v| v.to_string_value())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "other".to_string());
        let task_raw = item
            .get("task")
            .map(|v| v.to_string_value())
            .unwrap_or_default();
        let task = truncate_chars(task_raw.trim(), 80);
        let mut entry = format!("- {} ({}, {})", sid, harness, status);
        if !task.is_empty() {
            entry.push_str(&format!(": {}", task));
        }
        lines.push(entry);
    }
    if lines.is_empty() {
        return String::new();
    }
    let text = format!("Active agents in project:\n{}", lines.join("\n"));
    truncate_chars(&text, 1100).to_string()
}

fn format_conflicts(conflicts: Option<&JsonValue>) -> String {
    let Some(items) = conflicts.and_then(|v| v.as_array()) else {
        return String::new();
    };
    if items.is_empty() {
        return String::new();
    }
    let mut lines = Vec::new();
    for item in items.iter().take(5) {
        if !matches!(item, JsonValue::Object(_)) {
            continue;
        }
        let path = item
            .get("path")
            .map(|v| v.to_string_value())
            .unwrap_or_default();
        let other = item
            .get("otherSessionId")
            .map(|v| v.to_string_value())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "other".to_string());
        let harness = item
            .get("otherHarness")
            .map(|v| v.to_string_value())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "agent".to_string());
        let reason = item
            .get("reason")
            .map(|v| v.to_string_value())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "conflict".to_string());
        let task_raw = item
            .get("otherTask")
            .map(|v| v.to_string_value())
            .unwrap_or_default();
        let task = truncate_chars(task_raw.trim(), 60);
        let mut detail = format!("{} ({} by {}/{}", path, reason, other, harness);
        if !task.is_empty() {
            detail.push_str(&format!(": {}", task));
        }
        detail.push(')');
        lines.push(detail);
    }
    lines.join("; ")
}

fn emit_additional_context(event_name: &str, text: &str) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    let out = JsonValue::obj(vec![(
        "hookSpecificOutput",
        JsonValue::obj(vec![
            ("hookEventName", JsonValue::str_val(event_name)),
            (
                "additionalContext",
                JsonValue::str_val(truncate_chars(trimmed, 9000)),
            ),
        ]),
    )]);
    println!("{}", out.serialize());
}

fn emit_deny(harness: &str, reason: &str) {
    if harness == "gemini" {
        let out = JsonValue::obj(vec![
            ("decision", JsonValue::str_val("deny")),
            ("reason", JsonValue::str_val(reason)),
        ]);
        println!("{}", out.serialize());
    } else {
        let out = JsonValue::obj(vec![(
            "hookSpecificOutput",
            JsonValue::obj(vec![
                ("hookEventName", JsonValue::str_val("PreToolUse")),
                ("permissionDecision", JsonValue::str_val("deny")),
                ("permissionDecisionReason", JsonValue::str_val(reason)),
            ]),
        )]);
        println!("{}", out.serialize());
    }
}

fn load_project_profile(project_root: &str) -> JsonValue {
    if project_root.trim().is_empty() {
        return JsonValue::Object(Vec::new());
    }
    let path = Path::new(project_root).join(".9router.json");
    let Ok(meta) = fs::symlink_metadata(&path) else {
        return JsonValue::Object(Vec::new());
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 65536 {
        return JsonValue::Object(Vec::new());
    }
    let Ok(raw) = fs::read_to_string(&path) else {
        return JsonValue::Object(Vec::new());
    };
    match json::parse(&raw) {
        Ok(v @ JsonValue::Object(_)) => v,
        _ => JsonValue::Object(Vec::new()),
    }
}

fn format_project_profile(profile: &JsonValue) -> String {
    if !matches!(profile, JsonValue::Object(_)) {
        return String::new();
    }
    let mut bits = Vec::new();
    if let Some(combo) = profile.get("default_combo").and_then(|v| v.as_str()) {
        let t = combo.trim();
        if !t.is_empty() {
            bits.push(format!("combo={}", t));
        }
    }
    if let Some(mode) = profile.get("smart_mode").and_then(|v| v.as_str()) {
        let t = mode.trim();
        if !t.is_empty() {
            bits.push(format!("mode={}", t));
        }
    }
    if let Some(verify) = profile.get("verify_fast_cmd").and_then(|v| v.as_str()) {
        let t = verify.trim();
        if !t.is_empty() {
            bits.push(format!("verify={}", t));
        }
    }
    if let Some(arr) = profile.get("allowed_dirs").and_then(|v| v.as_array()) {
        let dirs: Vec<&str> = arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(8)
            .collect();
        if !dirs.is_empty() {
            bits.push(format!("allowed_dirs={}", dirs.join(",")));
        }
    }
    if let Some(arr) = profile.get("mcp_working_set").and_then(|v| v.as_array()) {
        let mcps: Vec<&str> = arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(8)
            .collect();
        if !mcps.is_empty() {
            bits.push(format!("mcp={}", mcps.join(",")));
        }
    }
    if bits.is_empty() {
        String::new()
    } else {
        format!("[Project Profile] {}", bits.join(" | "))
    }
}

fn post_queue_api(payload: &JsonValue, port: &str, deadline: Instant) -> Option<JsonValue> {
    let now = Instant::now();
    if deadline <= now {
        return None;
    }
    let remaining = deadline - now;
    if remaining <= Duration::from_millis(20) {
        return None;
    }
    let timeout_ms = remaining.min(Duration::from_millis(350)).as_millis() as u64;
    let (status, body) =
        request_api("POST", "/api/native-agents/queue", Some(payload), port, timeout_ms).ok()?;
    if !(200..300).contains(&status) {
        return None;
    }
    if body.trim().is_empty() {
        return Some(JsonValue::Object(Vec::new()));
    }
    json::parse(&body).ok()
}

fn handle_session_start(
    payload: &JsonValue,
    harness: &str,
    session_id: &str,
    cwd: &str,
    project_root: &str,
    port: &str,
    deadline: Instant,
) {
    let task_raw = env::var("AGENT_BOARD_TASK")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env::var("NINEROUTER_TASK").ok())
        .unwrap_or_default();
    let task = truncate_chars(task_raw.trim(), 500).to_string();
    let profile = load_project_profile(project_root);

    let mut req = JsonValue::obj(vec![
        ("action", JsonValue::str_val("agent.register")),
        ("sessionId", JsonValue::str_val(session_id)),
        ("harness", JsonValue::str_val(harness)),
        ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
        (
            "projectRoot",
            JsonValue::str_val(truncate_chars(project_root, 512)),
        ),
        ("task", JsonValue::str_val(task)),
        ("status", JsonValue::str_val("active")),
        ("pid", JsonValue::int(agent_pid() as i64)),
    ]);

    if let Some(arr) = profile.get("allowed_dirs").and_then(|v| v.as_array()) {
        let dirs: Vec<JsonValue> = arr
            .iter()
            .filter_map(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .take(50)
            .map(|s| JsonValue::str_val(truncate_chars(s, 512)))
            .collect();
        if !dirs.is_empty() {
            req.set("allowedDirs", JsonValue::Array(dirs));
        }
    }

    if let Some(model) = payload.get("model").and_then(|v| v.as_str()) {
        let trimmed = model.trim();
        if !trimmed.is_empty() {
            req.set("model", JsonValue::str_val(truncate_chars(trimmed, 128)));
        }
    }

    let mut parts = Vec::new();
    if let Some(res) = post_api(&req, port, deadline) {
        if matches!(res, JsonValue::Object(_)) {
            let agents = res
                .get("otherAgents")
                .or_else(|| res.get("activeAgents"))
                .or_else(|| res.get("agents"));
            let summary = format_other_agents(agents, session_id);
            if !summary.is_empty() {
                parts.push(summary);
            }
        }
    }
    let profile_line = format_project_profile(&profile);
    if !profile_line.is_empty() {
        parts.push(profile_line);
    }
    if !parts.is_empty() {
        emit_additional_context("SessionStart", &parts.join("\n\n"));
    }
}

fn handle_user_prompt(
    payload: &JsonValue,
    harness: &str,
    session_id: &str,
    cwd: &str,
    project_root: &str,
    port: &str,
    deadline: Instant,
) {
    reset_zero_progress_for_user_prompt(session_id);
    let prompt_raw = payload
        .get("prompt")
        .or_else(|| payload.get("user_prompt"))
        .map(|v| v.to_string_value())
        .unwrap_or_default();
    spool_user_prompt(&prompt_raw, harness, session_id, project_root, cwd);
    let mut prompt = prompt_raw.trim().to_string();
    if prompt.starts_with('<') {
        prompt.clear();
    }

    let hb_req = JsonValue::obj(vec![
        ("action", JsonValue::str_val("agent.heartbeat")),
        ("sessionId", JsonValue::str_val(session_id)),
        ("status", JsonValue::str_val("active")),
        ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
        (
            "projectRoot",
            JsonValue::str_val(truncate_chars(project_root, 512)),
        ),
        ("pid", JsonValue::int(agent_pid() as i64)),
    ]);
    let hb = post_api(&hb_req, port, deadline);

    let missing_session = match &hb {
        None => true,
        Some(v @ JsonValue::Object(_)) => {
            let has_sid = v.get("session_id").is_some_and(|x| x.is_truthy_str())
                || v.get("sessionId").is_some_and(|x| x.is_truthy_str());
            !has_sid
        }
        Some(_) => false,
    };

    if missing_session {
        let reg_req = JsonValue::obj(vec![
            ("action", JsonValue::str_val("agent.register")),
            ("sessionId", JsonValue::str_val(session_id)),
            ("harness", JsonValue::str_val(harness)),
            ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
            (
                "projectRoot",
                JsonValue::str_val(truncate_chars(project_root, 512)),
            ),
            ("task", JsonValue::str_val(truncate_chars(&prompt, 200))),
            ("status", JsonValue::str_val("active")),
            ("pid", JsonValue::int(agent_pid() as i64)),
        ]);
        post_api(&reg_req, port, deadline);
    } else if let Some(ref hb_val @ JsonValue::Object(_)) = hb {
        let hb_task = hb_val
            .get("task")
            .map(|v| v.to_string_value())
            .unwrap_or_default();
        if hb_task.trim().is_empty() && !prompt.is_empty() {
            let upd_req = JsonValue::obj(vec![
                ("action", JsonValue::str_val("agent.heartbeat")),
                ("sessionId", JsonValue::str_val(session_id)),
                ("task", JsonValue::str_val(truncate_chars(&prompt, 200))),
            ]);
            post_api(&upd_req, port, deadline);
        }
    }

    let mut parts = Vec::new();
    let room_req = JsonValue::obj(vec![
        ("action", JsonValue::str_val("room.read")),
        ("sessionId", JsonValue::str_val(session_id)),
        (
            "projectRoot",
            JsonValue::str_val(truncate_chars(project_root, 512)),
        ),
        ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
        ("maxTokens", JsonValue::int(600)),
        ("markAsRead", JsonValue::Bool(true)),
    ]);
    if let Some(room_res) = post_api(&room_req, port, deadline) {
        if matches!(room_res, JsonValue::Object(_)) {
            let room_text = room_res
                .get("text")
                .map(|v| v.to_string_value())
                .unwrap_or_default();
            let trimmed = room_text.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
            let conflict_text = format_conflicts(room_res.get("conflicts"));
            if !conflict_text.is_empty() {
                parts.push(format!("Agent Board conflicts: {}", conflict_text));
            }
        }
    }

    if let Some(ref hb_val @ JsonValue::Object(_)) = hb {
        let conflict_text = format_conflicts(hb_val.get("conflicts"));
        if !conflict_text.is_empty() {
            parts.push(format!("Agent Board conflicts: {}", conflict_text));
        }
    }

    if !parts.is_empty() {
        let event_name = if harness == "gemini" {
            "BeforeAgent"
        } else {
            "UserPromptSubmit"
        };
        emit_additional_context(event_name, &parts.join("\n\n"));
    }
}

fn handle_pre_tool(
    payload: &JsonValue,
    harness: &str,
    session_id: &str,
    cwd: &str,
    project_root: &str,
    port: &str,
    deadline: Instant,
) {
    let (paths, op, _tool_name) = extract_tool_targets(payload);
    let command = extract_shell_command(payload);
    if paths.is_empty() && op.is_none() && command.is_empty() {
        return;
    }

    let override_flag = env::var("NINEROUTER_OVERRIDE")
        .map(|v| v.trim() == "1")
        .unwrap_or(false);

    let path_vals: Vec<JsonValue> = paths
        .iter()
        .take(50)
        .map(|p| JsonValue::str_val(p.clone()))
        .collect();

    let mut check_req = JsonValue::obj(vec![
        ("action", JsonValue::str_val("conflict.check")),
        ("sessionId", JsonValue::str_val(session_id)),
        ("paths", JsonValue::Array(path_vals)),
        (
            "op",
            JsonValue::str_val(op.as_deref().unwrap_or("edit")),
        ),
        ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
        (
            "projectRoot",
            JsonValue::str_val(truncate_chars(project_root, 512)),
        ),
    ]);
    if !command.is_empty() {
        check_req.set(
            "command",
            JsonValue::str_val(truncate_chars(&command, 16384)),
        );
    }

    let tool_input = payload.get("tool_input").or_else(|| payload.get("args"));
    let challenge_id_raw = env::var("NINEROUTER_2FA_CHALLENGE_ID")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            tool_input
                .and_then(|ti| ti.get("challengeId"))
                .map(|v| v.to_string_value())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_default();
    let approval_token_raw = env::var("NINEROUTER_2FA_TOKEN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            tool_input
                .and_then(|ti| ti.get("approvalToken"))
                .map(|v| v.to_string_value())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_default();
    let challenge_id = challenge_id_raw.trim();
    let approval_token = approval_token_raw.trim();
    if !challenge_id.is_empty() && !approval_token.is_empty() {
        check_req.set(
            "challengeId",
            JsonValue::str_val(truncate_chars(challenge_id, 256)),
        );
        check_req.set(
            "approvalToken",
            JsonValue::str_val(truncate_chars(approval_token, 256)),
        );
    }

    let res = post_api(&check_req, port, deadline);
    let op_str = op.as_deref().unwrap_or("");
    let is_destructive = matches!(op_str, "delete" | "move" | "bash_rm");

    let Some(res_val) = res else {
        let fail_closed = env::var("NINEROUTER_FAILSAFE")
            .map(|v| v.trim() == "fail-closed-on-delete-only")
            .unwrap_or(false);
        if is_destructive && fail_closed && !override_flag {
            emit_deny(
                harness,
                "Agent Board failsafe: server unreachable during delete operation",
            );
        }
        return;
    };

    let mut policy = "warn".to_string();
    let mut conflicts: Vec<JsonValue> = Vec::new();
    let mut overridden = override_flag;
    let mut warned_flag = false;

    match &res_val {
        JsonValue::Object(_) => {
            let taint_flag = res_val
                .get("taintBlocked")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut blocked_reason = res_val
                .get("taintBlockReason")
                .map(|v| v.to_string_value())
                .unwrap_or_default()
                .trim()
                .to_string();
            let mut has_blocked_finding = false;
            if let Some(sg_arr) = res_val.get("shellGuard").and_then(|v| v.as_array()) {
                for item in sg_arr {
                    if item.get("verdict").map(|v| v.to_string_value()) == Some("block".to_string()) {
                        has_blocked_finding = true;
                        if blocked_reason.is_empty() {
                            if let Some(r) = item.get("reason").map(|v| v.to_string_value()) {
                                let rt = r.trim();
                                if !rt.is_empty() {
                                    blocked_reason = rt.to_string();
                                }
                            }
                        }
                    }
                }
            }
            if taint_flag || has_blocked_finding {
                let msg = if blocked_reason.is_empty() {
                    "tainted session".to_string()
                } else {
                    blocked_reason
                };
                emit_deny(harness, &format!("9Router Taint Guard blocked command: {}", msg));
                return;
            }
            if let Some(p) = res_val
                .get("policy")
                .or_else(|| res_val.get("conflict_policy"))
            {
                let ps = p.to_string_value();
                if !ps.is_empty() {
                    policy = ps.to_ascii_lowercase();
                }
            }
            if res_val
                .get("overridden")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                overridden = true;
            }
            warned_flag = res_val
                .get("warned")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if let Some(arr) = res_val.get("conflicts").and_then(|v| v.as_array()) {
                conflicts = arr.to_vec();
            }
        }
        JsonValue::Array(arr) => {
            conflicts = arr.clone();
            for item in &conflicts {
                if let Some(p) = item.get("policy") {
                    let ps = p.to_string_value();
                    if !ps.is_empty() {
                        policy = ps.to_ascii_lowercase();
                        break;
                    }
                }
            }
        }
        _ => {}
    }

    let conflicts_val = JsonValue::Array(conflicts.clone());
    if !conflicts.is_empty() && policy == "block" && !overridden {
        let op_label = op.as_deref().unwrap_or("tool");
        let reason = format!(
            "Agent Board blocked {}: {}",
            op_label,
            format_conflicts(Some(&conflicts_val))
        );
        emit_deny(harness, &reason);
        return;
    }

    let should_warn_or_override =
        !conflicts.is_empty() && (policy == "warn" || overridden || warned_flag);

    if should_warn_or_override && is_destructive {
        let mut backup_paths: Vec<String> = paths.clone();
        if backup_paths.is_empty() {
            for c in &conflicts {
                if let Some(p) = c.get("path").and_then(|v| v.as_str()) {
                    if !p.is_empty() {
                        backup_paths.push(p.to_string());
                    }
                }
            }
        }
        if !backup_paths.is_empty() {
            let bp_vals: Vec<JsonValue> = backup_paths
                .iter()
                .take(50)
                .map(|p| JsonValue::str_val(p.clone()))
                .collect();
            let backup_req = JsonValue::obj(vec![
                ("action", JsonValue::str_val("shadow.backup")),
                ("sessionId", JsonValue::str_val(session_id)),
                ("paths", JsonValue::Array(bp_vals)),
                ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
                (
                    "projectRoot",
                    JsonValue::str_val(truncate_chars(project_root, 512)),
                ),
            ]);
            let cp_id = post_api(&backup_req, port, deadline).and_then(|res| {
                res.get("id")
                    .or_else(|| res.get("checkpointId"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            });
            mark_session_edit(session_id, &backup_paths, Path::new(cwd), cp_id.as_deref());
        }
    }

    if matches!(op_str, "edit" | "write" | "create") && !paths.is_empty() {
        let claim_paths: Vec<JsonValue> = paths
            .iter()
            .take(50)
            .map(|p| JsonValue::str_val(p.clone()))
            .collect();
        let claim_req = JsonValue::obj(vec![
            ("action", JsonValue::str_val("claim.add")),
            ("sessionId", JsonValue::str_val(session_id)),
            ("paths", JsonValue::Array(claim_paths)),
            ("kind", JsonValue::str_val("editing")),
            ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
            (
                "projectRoot",
                JsonValue::str_val(truncate_chars(project_root, 512)),
            ),
        ]);
        post_api(&claim_req, port, deadline);
    }

    if should_warn_or_override {
        let prefix = if overridden {
            "Agent Board conflict override"
        } else {
            "Agent Board conflict warning"
        };
        let warn_text = format!("{}: {}", prefix, format_conflicts(Some(&conflicts_val)));
        let event_name = if harness == "gemini" {
            "BeforeTool"
        } else {
            "PreToolUse"
        };
        let out = JsonValue::obj(vec![
            ("systemMessage", JsonValue::str_val(warn_text.clone())),
            (
                "hookSpecificOutput",
                JsonValue::obj(vec![
                    ("hookEventName", JsonValue::str_val(event_name)),
                    ("additionalContext", JsonValue::str_val(warn_text)),
                ]),
            ),
        ]);
        println!("{}", out.serialize());
    }
}

fn resolve_chronos_events_path() -> PathBuf {
    if let Ok(p) = env::var("NINEROUTER_CHRONOS_EVENTS_PATH") {
        let t = p.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    if let Ok(dd) = env::var("DATA_DIR") {
        let t = dd.trim();
        if !t.is_empty() {
            return PathBuf::from(t).join("chronos-events.jsonl");
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home).join(".9router").join("chronos-events.jsonl")
}

fn emit_chronos_tool_metadata_to(
    events_path: &Path,
    payload: &JsonValue,
    harness: &str,
    session_id: &str,
    project_root: &str,
) {
    if !is_chronos_enabled() {
        return;
    }
    let (paths, op, tool_name) = extract_tool_targets(payload);
    if tool_name.is_empty() {
        return;
    }
    let is_shell = matches!(tool_name.as_str(), "Bash" | "run_shell_command");
    if op.is_none() && !is_shell {
        return;
    }

    let bounded_targets: Vec<JsonValue> = paths
        .iter()
        .take(10)
        .map(|p| JsonValue::str_val(truncate_chars(p, 256)))
        .collect();

    let mut entry = JsonValue::obj(vec![
        ("ts", JsonValue::str_val(utc_now_iso())),
        ("harness", JsonValue::str_val(truncate_chars(harness, 32))),
        ("sessionId", JsonValue::str_val(truncate_chars(session_id, 128))),
        ("tool", JsonValue::str_val(truncate_chars(&tool_name, 64))),
        ("op", JsonValue::str_val(op.as_deref().unwrap_or("unknown"))),
        ("targets", JsonValue::Array(bounded_targets)),
        ("projectRoot", JsonValue::str_val(truncate_chars(project_root, 256))),
    ]);

    if is_shell {
        let cmd = extract_shell_command(payload);
        let effect = classify_shell_effect(&cmd);
        entry.set("shellEffect", JsonValue::str_val(effect.as_str()));
    }

    if let Ok(meta) = fs::symlink_metadata(events_path) {
        if meta.file_type().is_symlink() {
            return;
        }
    }
    if let Some(parent) = events_path.parent() {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if meta.file_type().is_symlink() {
                return;
            }
        }
        let _ = fs::create_dir_all(parent);
        #[cfg(unix)]
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }

    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    opts.mode(0o600);
    if let Ok(mut file) = opts.open(events_path) {
        let mut line = entry.serialize();
        line.push('\n');
        let _ = file.write_all(line.as_bytes());
    }
}

fn handle_post_tool(
    payload: &JsonValue,
    harness: &str,
    session_id: &str,
    cwd: &str,
    project_root: &str,
    port: &str,
    deadline: Instant,
) {
    let chronos_path = resolve_chronos_events_path();
    emit_chronos_tool_metadata_to(&chronos_path, payload, harness, session_id, project_root);

    let (paths, op, tool_name) = extract_tool_targets(payload);
    let Some(op_str) = op else {
        return;
    };
    if paths.is_empty() {
        return;
    }
    if matches!(op_str.as_str(), "edit" | "write" | "create") {
        mark_session_edit(session_id, &paths, Path::new(cwd), None);
    }
    for raw_path in paths.iter().take(10) {
        if deadline.saturating_duration_since(Instant::now()) <= Duration::from_millis(20) {
            break;
        }
        let mut req = JsonValue::obj(vec![
            ("action", JsonValue::str_val("event.record")),
            ("sessionId", JsonValue::str_val(session_id)),
            ("path", JsonValue::str_val(truncate_chars(raw_path, 1024))),
            ("op", JsonValue::str_val(&op_str)),
            ("tool", JsonValue::str_val(truncate_chars(&tool_name, 64))),
            ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
            (
                "projectRoot",
                JsonValue::str_val(truncate_chars(project_root, 512)),
            ),
        ]);
        if let Some(sha_after) = compute_sha256(raw_path, cwd) {
            req.set("shaAfter", JsonValue::str_val(sha_after));
        }
        post_api(&req, port, deadline);
    }
}

fn handle_stop(
    payload: &JsonValue,
    _harness: &str,
    session_id: &str,
    cwd: &str,
    project_root: &str,
    port: &str,
    deadline: Instant,
) {
    let req = JsonValue::obj(vec![
        ("action", JsonValue::str_val("agent.heartbeat")),
        ("sessionId", JsonValue::str_val(session_id)),
        ("status", JsonValue::str_val("idle")),
        ("cwd", JsonValue::str_val(truncate_chars(cwd, 512))),
        (
            "projectRoot",
            JsonValue::str_val(truncate_chars(project_root, 512)),
        ),
        ("pid", JsonValue::int(agent_pid() as i64)),
    ]);
    post_api(&req, port, deadline);
    let auto_pull = env::var("NINEROUTER_AUTO_PULL")
        .ok()
        .map(|s| s.trim() == "1")
        .unwrap_or(false)
        || matches!(payload.get("auto_pull"), Some(JsonValue::Bool(true)));
    if !auto_pull {
        return;
    }
    let verify_passed = match env::var("NINEROUTER_VERIFY_FAST_PASSED") {
        Ok(v) => !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no"),
        Err(_) => match payload.get("verify_fast_passed") {
            Some(JsonValue::Bool(b)) => *b,
            _ => true,
        },
    };
    let claim_req = JsonValue::obj(vec![
        ("action", JsonValue::str_val("claim")),
        ("agentId", JsonValue::str_val(session_id)),
        (
            "projectRoot",
            JsonValue::str_val(truncate_chars(project_root, 512)),
        ),
        ("verifyFastPassed", JsonValue::Bool(verify_passed)),
    ]);
    if let Some(res) = post_queue_api(&claim_req, port, deadline) {
        let claimed = matches!(res.get("claimed"), Some(JsonValue::Bool(true)));
        let paused = matches!(res.get("paused"), Some(JsonValue::Bool(true)));
        if claimed {
            if let Some(task) = res.get("task") {
                let title = task
                    .get("title")
                    .map(|v| v.to_string_value())
                    .unwrap_or_default();
                let id = task
                    .get("id")
                    .map(|v| v.to_string_value())
                    .unwrap_or_default();
                emit_additional_context(
                    "Stop",
                    &format!(
                        "LOUNGE Queue claimed next task [{}]: {}",
                        truncate_chars(id.trim(), 64),
                        truncate_chars(title.trim(), 160)
                    ),
                );
            }
        } else if paused {
            emit_additional_context("Stop", "LOUNGE Queue paused: verify_fast failed");
        }
    }
}

fn handle_session_end(
    _payload: &JsonValue,
    _harness: &str,
    session_id: &str,
    _cwd: &str,
    _project_root: &str,
    port: &str,
    deadline: Instant,
) {
    let req = JsonValue::obj(vec![
        ("action", JsonValue::str_val("agent.end")),
        ("sessionId", JsonValue::str_val(session_id)),
        ("status", JsonValue::str_val("done")),
    ]);
    post_api(&req, port, deadline);
}

fn run() -> i32 {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return 0;
    }

    let mut mode: Option<String> = None;
    let mut harness_arg: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--harness" {
            if i + 1 < args.len() {
                harness_arg = Some(args[i + 1].clone());
                i += 2;
                continue;
            }
        } else if let Some(rest) = a.strip_prefix("--harness=") {
            harness_arg = Some(rest.to_string());
            i += 1;
            continue;
        } else if !a.starts_with('-') && mode.is_none() {
            mode = Some(a.clone());
        }
        i += 1;
    }

    let Some(mode) = mode else {
        return 0;
    };
    if !matches!(
        mode.as_str(),
        "session_start" | "user_prompt" | "pre_tool" | "post_tool" | "stop" | "session_end"
    ) {
        return 0;
    }

    let deadline = Instant::now() + Duration::from_millis(TOTAL_BUDGET_MS);
    let payload = read_stdin_json(deadline);

    let raw_harness = harness_arg
        .unwrap_or_else(|| "claude".to_string())
        .trim()
        .to_ascii_lowercase();
    let harness = match raw_harness.as_str() {
        "claude" | "claude-3p" | "gemini" | "antigravity" | "hermes" | "opencode" | "codex"
        | "other" => raw_harness.as_str(),
        _ => "other",
    };

    let cwd_env = env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cwd = payload
        .get("cwd")
        .map(|v| v.to_string_value())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(cwd_env);
    let cwd = cwd.trim().to_string();
    let project_root = find_project_root(&cwd);

    let session_id_raw = payload
        .get("session_id")
        .map(|v| v.to_string_value())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            env::var("AGENT_BOARD_SESSION_ID")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            env::var("CLAUDE_SESSION_ID")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            env::var("GEMINI_SESSION_ID")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| format!("{}-{}", harness, agent_pid()));
    let session_id = truncate_chars(session_id_raw.trim(), 128).to_string();
    let port = get_port();

    match mode.as_str() {
        "session_start" => {
            handle_session_start(&payload, harness, &session_id, &cwd, &project_root, &port, deadline)
        }
        "user_prompt" => {
            handle_user_prompt(&payload, harness, &session_id, &cwd, &project_root, &port, deadline)
        }
        "pre_tool" => {
            handle_pre_tool(&payload, harness, &session_id, &cwd, &project_root, &port, deadline)
        }
        "post_tool" => {
            handle_post_tool(&payload, harness, &session_id, &cwd, &project_root, &port, deadline)
        }
        "stop" => handle_stop(&payload, harness, &session_id, &cwd, &project_root, &port, deadline),
        "session_end" => {
            handle_session_end(&payload, harness, &session_id, &cwd, &project_root, &port, deadline)
        }
        _ => {}
    }

    0
}

fn main() {
    let code = std::panic::catch_unwind(run).unwrap_or(0);
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_board_hook::shell::parse_shell_targets;

    #[test]
    fn test_json_roundtrip() {
        let raw = r#"{"str":"hello \"world\"\nA😀","num":42,"neg":-3.5,"ok":true,"nil":null,"arr":[1,false,"x"]}"#;
        let parsed = json::parse(raw).expect("valid json");
        assert_eq!(
            parsed.get("str").and_then(|v| v.as_str()),
            Some("hello \"world\"\nA😀")
        );
        assert_eq!(parsed.get("ok").and_then(|v| v.as_bool()), Some(true));
        let serialized = parsed.serialize();
        let reparsed = json::parse(&serialized).expect("reparse");
        assert_eq!(parsed, reparsed);
    }

    #[test]
    fn test_sha256_fips_abc() {
        let mut h = Sha256::new();
        h.update(b"abc");
        assert_eq!(
            h.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn test_shell_target_parsing() {
        let (targets, op) = parse_shell_targets("rm -rf src/index.js && echo done", "/tmp");
        assert_eq!(op.as_deref(), Some("bash_rm"));
        assert_eq!(targets, vec!["src/index.js"]);

        let (targets, op) = parse_shell_targets("mv a.txt b.txt", "/tmp");
        assert_eq!(op.as_deref(), Some("move"));
        assert_eq!(targets, vec!["a.txt", "b.txt"]);

        let (targets, op) = parse_shell_targets(
            r#"python3 -c "import os; os.remove('/tmp/x.txt')""#,
            "/tmp",
        );
        assert_eq!(op.as_deref(), Some("delete"));
        assert_eq!(targets, vec!["/tmp/x.txt"]);

        let (targets, op) = parse_shell_targets(
            r#"node -e "require('fs').writeFileSync('/tmp/w.txt', 'hi')""#,
            "/tmp",
        );
        assert_eq!(op.as_deref(), Some("write"));
        assert_eq!(targets, vec!["/tmp/w.txt"]);

        let (targets, op) = parse_shell_targets("echo hi > out.log", "/tmp");
        assert_eq!(op.as_deref(), Some("write"));
        assert_eq!(targets, vec!["out.log"]);
    }

    #[test]
    fn test_proc_stat_parsing() {
        let line = "12345 (bash) S 12340 12345 12345 0 -1 4194304 100 0 0 0";
        assert_eq!(parse_proc_stat(line), Some(("bash".to_string(), 12340)));

        let tricky = "999 (my (proc) name) R 888 999 999";
        assert_eq!(
            parse_proc_stat(tricky),
            Some(("my (proc) name".to_string(), 888))
        );
    }

    #[test]
    fn test_spool_user_prompt_strips_redacts_and_sets_0600() {
        let tmp_dir = env::temp_dir().join(format!("9router_hook_spool_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).unwrap();
        let spool = tmp_dir.join("prompt-spool.jsonl");
        let disabled = tmp_dir.join("prompt-vault.disabled");

        let raw = "<system-reminder>noise</system-reminder>fix auth\nline2 with sk-1234567890abcdef, password=\"my secret value\" and Bearer secret-tok 😀";
        spool_user_prompt_to(&spool, &disabled, raw, "claude", "sess-1", "/tmp/proj");

        let content = fs::read_to_string(&spool).unwrap();
        assert!(content.contains("fix auth\\nline2"));
        assert!(!content.contains("noise"));
        assert!(!content.contains("1234567890abcdef"));
        assert!(!content.contains("my secret value"));
        assert!(!content.contains("secret-tok"));
        #[cfg(unix)]
        {
            let mode = fs::metadata(&spool).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        fs::write(&disabled, "1").unwrap();
        spool_user_prompt_to(&spool, &disabled, "should skip", "claude", "sess-1", "/tmp/proj");
        let after = fs::read_to_string(&spool).unwrap();
        assert!(!after.contains("should skip"));

        let emoji_str = "😀".repeat(10000);
        let cut = truncate_bytes(&emoji_str, 32768);
        assert!(cut.len() <= 32768);
        assert!(cut.len() % 4 == 0);

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_chronos_tool_metadata_opt_in_and_bounded_no_cas_capture() {
        static CHRONOS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = CHRONOS_LOCK.lock().unwrap();

        let tmp_dir = env::temp_dir().join(format!("9router_chronos_hook_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).unwrap();
        let events_path = tmp_dir.join("chronos-events.jsonl");

        let edit_payload = json::parse(
            r#"{"tool_name":"Write","tool_input":{"file_path":"/tmp/demo.txt","content":"SECRET_FILE_BODY_MUST_NOT_APPEAR"},"tool_response":{"output":"SECRET_TOOL_TRANSCRIPT"},"prompt":"SECRET_PROMPT_BODY"}"#,
        )
        .unwrap();

        env::remove_var("CHRONOS_ENABLED");
        emit_chronos_tool_metadata_to(&events_path, &edit_payload, "claude", "sess-1", "/tmp/proj");
        assert!(!events_path.exists());

        env::set_var("CHRONOS_ENABLED", "1");
        emit_chronos_tool_metadata_to(&events_path, &edit_payload, "claude", "sess-1", "/tmp/proj");

        let bash_payload = json::parse(
            r#"{"tool_name":"Bash","tool_input":{"command":"custom_unknown_cmd --secret=abc"}}"#,
        )
        .unwrap();
        emit_chronos_tool_metadata_to(&events_path, &bash_payload, "claude", "sess-1", "/tmp/proj");

        let unknown_tool = json::parse(r#"{"tool_name":"UnknownTool","tool_input":{}}"#).unwrap();
        emit_chronos_tool_metadata_to(&events_path, &unknown_tool, "claude", "sess-1", "/tmp/proj");

        let content = fs::read_to_string(&events_path).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(!content.contains("SECRET_FILE_BODY_MUST_NOT_APPEAR"));
        assert!(!content.contains("SECRET_TOOL_TRANSCRIPT"));
        assert!(!content.contains("SECRET_PROMPT_BODY"));
        assert!(!content.contains("custom_unknown_cmd"));
        assert!(lines[1].contains(r#""shellEffect":"unknown""#));
        assert!(!tmp_dir.join("shadow-backup").join("objects").exists());

        env::remove_var("CHRONOS_ENABLED");
        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_project_profile_load_and_format() {
        let tmp_dir = env::temp_dir().join(format!("9router_profile_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).unwrap();
        let profile_path = tmp_dir.join(".9router.json");
        fs::write(
            &profile_path,
            r#"{"default_combo":"fast-chain","smart_mode":"balanced","verify_fast_cmd":"npm test","allowed_dirs":["src","tests"],"mcp_working_set":["context7"]}"#,
        )
        .unwrap();
        let loaded = load_project_profile(&tmp_dir.to_string_lossy());
        let formatted = format_project_profile(&loaded);
        assert!(formatted.starts_with("[Project Profile]"));
        assert!(formatted.contains("combo=fast-chain"));
        assert!(formatted.contains("allowed_dirs=src,tests"));
        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
