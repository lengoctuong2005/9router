use std::path::Path;

use crate::json::JsonValue;

const DELETE_FUNCS: &[&str] = &[
    "remove",
    "unlink",
    "rmtree",
    "rmSync",
    "rmdirSync",
    "unlinkSync",
];

const WRITE_FUNCS: &[&str] = &["writeFile", "writeFileSync"];

pub fn shlex_split(input: &str) -> Result<Vec<String>, ()> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut chars = input.chars().peekable();

    while let Some(c) = chars.next() {
        if c.is_whitespace() {
            if in_token {
                tokens.push(std::mem::take(&mut current));
                in_token = false;
            }
        } else if c == '\'' {
            in_token = true;
            loop {
                match chars.next() {
                    Some('\'') => break,
                    Some(ch) => current.push(ch),
                    None => return Err(()),
                }
            }
        } else if c == '"' {
            in_token = true;
            loop {
                match chars.next() {
                    Some('"') => break,
                    Some('\\') => match chars.peek().copied() {
                        Some(esc @ ('"' | '\\' | '$' | '`' | '\n')) => {
                            chars.next();
                            if esc != '\n' {
                                current.push(esc);
                            }
                        }
                        Some(_) => current.push('\\'),
                        None => return Err(()),
                    },
                    Some(ch) => current.push(ch),
                    None => return Err(()),
                }
            }
        } else if c == '\\' {
            in_token = true;
            if let Some(esc) = chars.next() {
                if esc != '\n' {
                    current.push(esc);
                }
            } else {
                return Err(());
            }
        } else {
            in_token = true;
            current.push(c);
        }
    }
    if in_token {
        tokens.push(current);
    }
    Ok(tokens)
}

fn dedup_preserve(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn scan_inline_calls(code: &str) -> (bool, bool, Vec<String>) {
    let bytes = code.as_bytes();
    let mut has_any = false;
    let mut is_delete = false;
    let mut paths = Vec::new();
    let mut i = 0;

    while i < bytes.len() {
        if i > 0 && is_ident_byte(bytes[i - 1]) {
            i += 1;
            continue;
        }
        let mut matched_len = 0;
        let mut matched_del = false;
        for &fn_name in DELETE_FUNCS {
            let fl = fn_name.len();
            if bytes[i..].starts_with(fn_name.as_bytes())
                && (i + fl == bytes.len() || !is_ident_byte(bytes[i + fl]))
            {
                matched_len = fl;
                matched_del = true;
                break;
            }
        }
        if matched_len == 0 {
            for &fn_name in WRITE_FUNCS {
                let fl = fn_name.len();
                if bytes[i..].starts_with(fn_name.as_bytes())
                    && (i + fl == bytes.len() || !is_ident_byte(bytes[i + fl]))
                {
                    matched_len = fl;
                    break;
                }
            }
        }
        if matched_len > 0 {
            has_any = true;
            if matched_del {
                is_delete = true;
            }
            let mut j = i + matched_len;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'(' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && (bytes[j] == b'\'' || bytes[j] == b'"') {
                    j += 1;
                    let start = j;
                    while j < bytes.len() && bytes[j] != b'\'' && bytes[j] != b'"' {
                        j += 1;
                    }
                    if j > start && j < bytes.len() {
                        if let Ok(p) = std::str::from_utf8(&bytes[start..j]) {
                            paths.push(p.to_string());
                        }
                    }
                }
            }
            i += matched_len;
        } else {
            i += 1;
        }
    }

    (has_any, is_delete, paths)
}

pub fn parse_shell_targets(command: &str, cwd: &str) -> (Vec<String>, Option<String>) {
    if command.trim().is_empty() {
        return (Vec::new(), None);
    }
    let tokens = match shlex_split(command) {
        Ok(t) => t,
        Err(()) => command.split_whitespace().map(|s| s.to_string()).collect(),
    };

    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    for tok in tokens {
        if matches!(tok.as_str(), "&&" | "||" | ";" | "|") {
            if !current.is_empty() {
                segments.push(std::mem::take(&mut current));
            }
        } else {
            current.push(tok);
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }

    let mut targets: Vec<String> = Vec::new();
    let mut detected_op: Option<String> = None;
    let fallback_cwd = if cwd.is_empty() { "." } else { cwd };

    for seg in segments {
        if seg.is_empty() {
            continue;
        }
        for (idx, tok) in seg.iter().enumerate() {
            if matches!(tok.as_str(), ">" | "1>" | ">|" | "&>") && idx + 1 < seg.len() {
                let redir_target = &seg[idx + 1];
                if redir_target != "/dev/null" && !redir_target.starts_with('&') {
                    if detected_op.is_none() {
                        detected_op = Some("write".to_string());
                    }
                    targets.push(redir_target.clone());
                }
            }
        }

        let cmd = Path::new(&seg[0])
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&seg[0]);
        let args = &seg[1..];

        if cmd == "rm" || cmd == "rmdir" {
            detected_op = Some("bash_rm".to_string());
            for arg in args {
                if !arg.starts_with('-') {
                    targets.push(arg.clone());
                }
            }
        } else if cmd == "mv" {
            if detected_op.is_none() {
                detected_op = Some("move".to_string());
            }
            let non_flags: Vec<String> =
                args.iter().filter(|a| !a.starts_with('-')).cloned().collect();
            if non_flags.len() >= 2 {
                targets.extend(non_flags);
            }
        } else if cmd == "cp" {
            let non_flags: Vec<String> =
                args.iter().filter(|a| !a.starts_with('-')).cloned().collect();
            if non_flags.len() >= 2 {
                if detected_op.is_none() {
                    detected_op = Some("write".to_string());
                }
                if let Some(last) = non_flags.last() {
                    targets.push(last.clone());
                }
            }
        } else if cmd == "truncate" {
            if detected_op.is_none() {
                detected_op = Some("delete".to_string());
            }
            for arg in args {
                if !arg.starts_with('-') {
                    targets.push(arg.clone());
                }
            }
        } else if cmd == "find" && args.iter().any(|a| a == "-delete") {
            if detected_op.is_none() {
                detected_op = Some("delete".to_string());
            }
            let mut root_args = Vec::new();
            for a in args {
                if a.starts_with('-') || a == "(" || a == "!" {
                    break;
                }
                root_args.push(a.clone());
            }
            if root_args.is_empty() {
                targets.push(fallback_cwd.to_string());
            } else {
                targets.extend(root_args);
            }
        } else if matches!(cmd, "npm" | "pnpm" | "yarn")
            && args
                .iter()
                .take(2)
                .any(|a| a == "clean" || a.starts_with("clean:"))
        {
            if detected_op.is_none() {
                detected_op = Some("delete".to_string());
            }
            targets.push(fallback_cwd.to_string());
        } else if cmd == "git" && !args.is_empty() {
            let sub = args[0].as_str();
            let rest = &args[1..];
            if sub == "clean" {
                if detected_op.is_none() {
                    detected_op = Some("delete".to_string());
                }
                let non_flags: Vec<String> =
                    rest.iter().filter(|a| !a.starts_with('-')).cloned().collect();
                if non_flags.is_empty() {
                    targets.push(fallback_cwd.to_string());
                } else {
                    targets.extend(non_flags);
                }
            } else if sub == "checkout" {
                if detected_op.is_none() {
                    detected_op = Some("delete".to_string());
                }
                if let Some(idx) = rest.iter().position(|a| a == "--") {
                    for a in &rest[idx + 1..] {
                        if !a.is_empty() {
                            targets.push(a.clone());
                        }
                    }
                } else {
                    targets.push(fallback_cwd.to_string());
                }
            } else if matches!(sub, "switch" | "restore" | "rebase") {
                if detected_op.is_none() {
                    detected_op = Some("delete".to_string());
                }
                let non_flags: Vec<String> =
                    rest.iter().filter(|a| !a.starts_with('-')).cloned().collect();
                if sub == "restore" && !non_flags.is_empty() {
                    targets.extend(non_flags);
                } else {
                    targets.push(fallback_cwd.to_string());
                }
            } else if sub == "stash"
                && rest.first().is_some_and(|r| r == "drop" || r == "clear")
            {
                if detected_op.is_none() {
                    detected_op = Some("delete".to_string());
                }
                targets.push(fallback_cwd.to_string());
            } else if sub == "reset" && rest.iter().any(|a| a == "--hard") {
                if detected_op.is_none() {
                    detected_op = Some("delete".to_string());
                }
                targets.push(fallback_cwd.to_string());
            }
        } else if (cmd == "python" || cmd == "python3" || cmd.starts_with("python3."))
            && args.iter().any(|a| a == "-c")
        {
            if let Some(c_idx) = args.iter().position(|a| a == "-c") {
                let code = args.get(c_idx + 1).map(|s| s.as_str()).unwrap_or("");
                let (has_any, is_delete, inline_paths) = scan_inline_calls(code);
                if has_any {
                    if is_delete {
                        detected_op = Some("delete".to_string());
                    } else if detected_op.is_none() {
                        detected_op = Some("write".to_string());
                    }
                    if inline_paths.is_empty() {
                        targets.push(fallback_cwd.to_string());
                    } else {
                        targets.extend(inline_paths);
                    }
                }
            }
        } else if cmd == "node" && args.iter().any(|a| a == "-e" || a == "--eval") {
            if let Some(e_idx) = args.iter().position(|a| a == "-e" || a == "--eval") {
                let code = args.get(e_idx + 1).map(|s| s.as_str()).unwrap_or("");
                let (has_any, is_delete, inline_paths) = scan_inline_calls(code);
                if has_any {
                    if is_delete {
                        detected_op = Some("delete".to_string());
                    } else if detected_op.is_none() {
                        detected_op = Some("write".to_string());
                    }
                    if inline_paths.is_empty() {
                        targets.push(fallback_cwd.to_string());
                    } else {
                        targets.extend(inline_paths);
                    }
                }
            }
        }
    }

    (dedup_preserve(targets), detected_op)
}

fn get_tool_input<'a>(payload: &'a JsonValue) -> Option<&'a JsonValue> {
    match payload.get("tool_input") {
        Some(v @ JsonValue::Object(_)) => Some(v),
        _ => match payload.get("args") {
            Some(v @ JsonValue::Object(_)) => Some(v),
            _ => None,
        },
    }
}

pub fn extract_shell_command(payload: &JsonValue) -> String {
    let tool_name = payload
        .get("tool_name")
        .map(|v| v.to_string_value())
        .unwrap_or_default();
    let tool_name = tool_name.trim();
    if tool_name != "Bash" && tool_name != "run_shell_command" {
        return String::new();
    }
    let Some(tool_input) = get_tool_input(payload) else {
        return String::new();
    };
    tool_input
        .get("command")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

pub fn extract_tool_targets(payload: &JsonValue) -> (Vec<String>, Option<String>, String) {
    let tool_name = payload
        .get("tool_name")
        .map(|v| v.to_string_value())
        .unwrap_or_default()
        .trim()
        .to_string();
    let normalized_tool = if tool_name.starts_with("mcp__") {
        tool_name.rsplit("__").next().unwrap_or(tool_name.as_str())
    } else {
        tool_name.as_str()
    };
    let tool_input = get_tool_input(payload);
    let cwd = payload
        .get("cwd")
        .map(|v| v.to_string_value())
        .unwrap_or_default()
        .trim()
        .to_string();

    if normalized_tool == "file_batch" {
        let mut paths = Vec::new();
        if let Some(ops) = tool_input
            .and_then(|ti| ti.get("operations"))
            .and_then(|v| v.as_array())
        {
            for op in ops {
                if let Some(s) = op.get("path").and_then(|v| v.as_str()) {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        paths.push(trimmed.to_string());
                    }
                }
            }
        }
        let deduped = dedup_preserve(paths);
        let op_kind = if deduped.is_empty() {
            None
        } else {
            Some("edit".to_string())
        };
        return (deduped, op_kind, tool_name);
    }

    if matches!(normalized_tool, "file_patch" | "file_insert") {
        if let Some(ti) = tool_input {
            if let Some(s) = ti.get("path").and_then(|v| v.as_str()) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return (
                        vec![trimmed.to_string()],
                        Some("edit".to_string()),
                        tool_name,
                    );
                }
            }
        }
        return (Vec::new(), None, tool_name);
    }

    if normalized_tool == "file_write" {
        if let Some(ti) = tool_input {
            if let Some(s) = ti.get("path").and_then(|v| v.as_str()) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return (
                        vec![trimmed.to_string()],
                        Some("write".to_string()),
                        tool_name,
                    );
                }
            }
        }
        return (Vec::new(), None, tool_name);
    }

    if normalized_tool == "file_read" {
        return (Vec::new(), None, tool_name);
    }

    if matches!(
        tool_name.as_str(),
        "Edit" | "MultiEdit" | "replace" | "edit_file" | "ApplyPatch" | "apply_patch"
    ) {
        let mut paths = Vec::new();
        if let Some(ti) = tool_input {
            for key in ["file_path", "path"] {
                if let Some(val) = ti.get(key).and_then(|v| v.as_str()) {
                    let trimmed = val.trim();
                    if !trimmed.is_empty() {
                        paths.push(trimmed.to_string());
                        break;
                    }
                }
            }
            if let Some(edits) = ti.get("edits").and_then(|v| v.as_array()) {
                for item in edits {
                    let val = item
                        .get("file_path")
                        .and_then(|v| v.as_str())
                        .or_else(|| item.get("path").and_then(|v| v.as_str()));
                    if let Some(s) = val {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            paths.push(trimmed.to_string());
                        }
                    }
                }
            }
        }
        return (dedup_preserve(paths), Some("edit".to_string()), tool_name);
    }

    if matches!(
        tool_name.as_str(),
        "Write" | "write_file" | "Create" | "create_file"
    ) {
        if let Some(ti) = tool_input {
            let val = ti
                .get("file_path")
                .and_then(|v| v.as_str())
                .or_else(|| ti.get("path").and_then(|v| v.as_str()));
            if let Some(s) = val {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return (
                        vec![trimmed.to_string()],
                        Some("write".to_string()),
                        tool_name,
                    );
                }
            }
        }
        return (Vec::new(), None, tool_name);
    }

    if matches!(tool_name.as_str(), "Delete" | "delete_file" | "remove_file") {
        if let Some(ti) = tool_input {
            let val = ti
                .get("file_path")
                .and_then(|v| v.as_str())
                .or_else(|| ti.get("path").and_then(|v| v.as_str()));
            if let Some(s) = val {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return (
                        vec![trimmed.to_string()],
                        Some("delete".to_string()),
                        tool_name,
                    );
                }
            }
        }
        return (Vec::new(), None, tool_name);
    }

    if tool_name == "NotebookEdit" {
        if let Some(ti) = tool_input {
            let val = ti
                .get("notebook_path")
                .and_then(|v| v.as_str())
                .or_else(|| ti.get("file_path").and_then(|v| v.as_str()))
                .or_else(|| ti.get("path").and_then(|v| v.as_str()));
            if let Some(s) = val {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return (
                        vec![trimmed.to_string()],
                        Some("edit".to_string()),
                        tool_name,
                    );
                }
            }
        }
        return (Vec::new(), None, tool_name);
    }

    if matches!(tool_name.as_str(), "Bash" | "run_shell_command") {
        let command = tool_input
            .and_then(|ti| ti.get("command"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let (targets, op) = parse_shell_targets(command, &cwd);
        return (targets, op, tool_name);
    }

    (Vec::new(), None, tool_name)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellEffect {
    ReadOnly,
    Mutating,
    Destructive,
    Unknown,
}

impl ShellEffect {
    pub fn as_str(&self) -> &'static str {
        match self {
            ShellEffect::ReadOnly => "read_only",
            ShellEffect::Mutating => "mutating",
            ShellEffect::Destructive => "destructive",
            ShellEffect::Unknown => "unknown",
        }
    }

    fn merge(self, other: Self) -> Self {
        match (self, other) {
            (ShellEffect::Destructive, _) | (_, ShellEffect::Destructive) => ShellEffect::Destructive,
            (ShellEffect::Unknown, _) | (_, ShellEffect::Unknown) => ShellEffect::Unknown,
            (ShellEffect::Mutating, _) | (_, ShellEffect::Mutating) => ShellEffect::Mutating,
            (ShellEffect::ReadOnly, ShellEffect::ReadOnly) => ShellEffect::ReadOnly,
        }
    }
}

fn has_shell_metachar_expansion(s: &str) -> bool {
    s.contains("$(") || s.contains('`') || s.contains("<(") || s.contains(">(")
}

fn has_unspaced_control_op(tok: &str) -> bool {
    tok.contains(';') || tok.contains('|') || tok.contains('>') || tok.contains('&')
}

fn is_readonly_git_subcommand(args: &[String]) -> bool {
    let Some(sub) = args.first().map(String::as_str) else {
        return false;
    };
    let rest = &args[1..];
    match sub {
        "status" | "log" | "diff" | "show" | "rev-parse" | "ls-files" | "ls-tree" | "describe" => true,
        "branch" => !rest.iter().any(|a| {
            matches!(
                a.as_str(),
                "-d" | "-D" | "-m" | "-M" | "-c" | "-C" | "--delete" | "--move" | "--copy"
            )
        }),
        "tag" => rest.is_empty() || rest.iter().any(|a| a == "-l" || a == "--list"),
        _ => false,
    }
}

fn is_readonly_cargo_subcommand(args: &[String]) -> bool {
    let Some(sub) = args.first().map(String::as_str) else {
        return false;
    };
    matches!(sub, "check" | "metadata" | "tree" | "version" | "--version")
}

fn classify_segment(seg: &[String]) -> ShellEffect {
    if seg.is_empty() {
        return ShellEffect::Unknown;
    }

    let mut has_non_null_redirect = false;
    for (idx, tok) in seg.iter().enumerate() {
        if has_shell_metachar_expansion(tok) {
            return ShellEffect::Unknown;
        }
        if matches!(tok.as_str(), ">" | ">>" | "1>" | "1>>" | "2>" | "2>>" | ">|" | "&>" | "&>>") {
            let target = seg.get(idx + 1).map(String::as_str).unwrap_or("");
            if target != "/dev/null" && !target.starts_with('&') {
                has_non_null_redirect = true;
            }
            continue;
        }
        if has_unspaced_control_op(tok) {
            return ShellEffect::Unknown;
        }
    }

    let cmd = Path::new(&seg[0])
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&seg[0]);
    let args = &seg[1..];

    if matches!(cmd, "rm" | "rmdir" | "unlink" | "shred" | "truncate" | "mkfs" | "dd") {
        return ShellEffect::Destructive;
    }

    if cmd == "find" {
        if args.iter().any(|a| a == "-delete") {
            return ShellEffect::Destructive;
        }
        if args.iter().any(|a| {
            matches!(
                a.as_str(),
                "-exec" | "-execdir" | "-ok" | "-okdir" | "-fprint" | "-fprintf" | "-fls"
            )
        }) {
            return ShellEffect::Unknown;
        }
        return if has_non_null_redirect {
            ShellEffect::Mutating
        } else {
            ShellEffect::ReadOnly
        };
    }

    if cmd == "git" {
        let Some(sub) = args.first().map(String::as_str) else {
            return ShellEffect::ReadOnly;
        };
        let rest = &args[1..];
        if sub == "clean"
            || (sub == "reset" && rest.iter().any(|a| a == "--hard"))
            || (sub == "checkout" && rest.iter().any(|a| a == "--"))
            || sub == "restore"
            || (sub == "stash" && rest.first().is_some_and(|r| r == "drop" || r == "clear"))
            || (sub == "branch" && rest.iter().any(|a| a == "-D" || a == "--delete"))
        {
            return ShellEffect::Destructive;
        }
        if is_readonly_git_subcommand(args) {
            return if has_non_null_redirect {
                ShellEffect::Mutating
            } else {
                ShellEffect::ReadOnly
            };
        }
        if matches!(
            sub,
            "add" | "commit" | "switch" | "checkout" | "merge" | "rebase" | "pull" | "fetch" | "push"
        ) {
            return ShellEffect::Mutating;
        }
        return ShellEffect::Unknown;
    }

    if matches!(cmd, "npm" | "pnpm" | "yarn") {
        if args
            .iter()
            .take(2)
            .any(|a| a == "clean" || a.starts_with("clean:"))
        {
            return ShellEffect::Destructive;
        }
        if args
            .first()
            .is_some_and(|a| matches!(a.as_str(), "install" | "i" | "add" | "remove" | "uninstall" | "update"))
        {
            return ShellEffect::Mutating;
        }
        return ShellEffect::Unknown;
    }

    if cmd == "cargo" {
        if args.first().is_some_and(|a| a == "clean") {
            return ShellEffect::Destructive;
        }
        if is_readonly_cargo_subcommand(args) {
            return if has_non_null_redirect {
                ShellEffect::Mutating
            } else {
                ShellEffect::ReadOnly
            };
        }
        if args
            .first()
            .is_some_and(|a| matches!(a.as_str(), "build" | "fmt" | "fix" | "install"))
        {
            return ShellEffect::Mutating;
        }
        return ShellEffect::Unknown;
    }

    if (cmd == "python" || cmd == "python3" || cmd.starts_with("python3."))
        && args.iter().any(|a| a == "-c")
    {
        if let Some(c_idx) = args.iter().position(|a| a == "-c") {
            let code = args.get(c_idx + 1).map(String::as_str).unwrap_or("");
            let (has_any, is_delete, _) = scan_inline_calls(code);
            if is_delete {
                return ShellEffect::Destructive;
            }
            if has_any {
                return ShellEffect::Mutating;
            }
        }
        return ShellEffect::Unknown;
    }

    if cmd == "node" && args.iter().any(|a| a == "-e" || a == "--eval") {
        if let Some(e_idx) = args.iter().position(|a| a == "-e" || a == "--eval") {
            let code = args.get(e_idx + 1).map(String::as_str).unwrap_or("");
            let (has_any, is_delete, _) = scan_inline_calls(code);
            if is_delete {
                return ShellEffect::Destructive;
            }
            if has_any {
                return ShellEffect::Mutating;
            }
        }
        return ShellEffect::Unknown;
    }

    if cmd == "sed" {
        if args.iter().any(|a| a == "-i" || a.starts_with("-i") || a == "--in-place" || a.starts_with("--in-place=")) {
            return ShellEffect::Mutating;
        }
        return if has_non_null_redirect {
            ShellEffect::Mutating
        } else {
            ShellEffect::ReadOnly
        };
    }

    if matches!(cmd, "mv" | "cp" | "mkdir" | "touch" | "chmod" | "chown" | "ln" | "tee") {
        return ShellEffect::Mutating;
    }

    if matches!(
        cmd,
        "ls" | "cat"
            | "head"
            | "tail"
            | "wc"
            | "pwd"
            | "echo"
            | "printf"
            | "which"
            | "type"
            | "whoami"
            | "id"
            | "uname"
            | "date"
            | "printenv"
            | "true"
            | "false"
            | "stat"
            | "file"
            | "readlink"
            | "realpath"
            | "basename"
            | "dirname"
            | "grep"
            | "rg"
            | "ag"
            | "ack"
            | "diff"
            | "cmp"
            | "md5sum"
            | "sha256sum"
            | "sha1sum"
    ) {
        return if has_non_null_redirect {
            ShellEffect::Mutating
        } else {
            ShellEffect::ReadOnly
        };
    }

    ShellEffect::Unknown
}

pub fn classify_shell_effect(command: &str) -> ShellEffect {
    if command.trim().is_empty() || has_shell_metachar_expansion(command) {
        return ShellEffect::Unknown;
    }
    let Ok(tokens) = shlex_split(command) else {
        return ShellEffect::Unknown;
    };
    if tokens.is_empty() {
        return ShellEffect::Unknown;
    }

    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    for tok in tokens {
        if matches!(tok.as_str(), "&&" | "||" | ";" | "|") {
            if current.is_empty() {
                return ShellEffect::Unknown;
            }
            segments.push(std::mem::take(&mut current));
        } else {
            current.push(tok);
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }
    if segments.is_empty() {
        return ShellEffect::Unknown;
    }

    let mut acc = ShellEffect::ReadOnly;
    for seg in &segments {
        acc = acc.merge(classify_segment(seg));
    }
    acc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_classify_shell_effect_conservatively() {
        assert_eq!(classify_shell_effect("ls -la && git status"), ShellEffect::ReadOnly);
        assert_eq!(classify_shell_effect("cargo test --offline"), ShellEffect::Unknown);
        assert_eq!(classify_shell_effect("echo hi > out.txt"), ShellEffect::Mutating);
        assert_eq!(classify_shell_effect("mv a.txt b.txt"), ShellEffect::Mutating);
        assert_eq!(classify_shell_effect("rm -rf build/"), ShellEffect::Destructive);
        assert_eq!(classify_shell_effect("git reset --hard HEAD"), ShellEffect::Destructive);
        assert_eq!(classify_shell_effect(""), ShellEffect::Unknown);
        assert_eq!(classify_shell_effect("echo $(whoami)"), ShellEffect::Unknown);
        assert_eq!(classify_shell_effect("custom_binary --flag"), ShellEffect::Unknown);
        assert_eq!(classify_shell_effect("custom_binary && ls"), ShellEffect::Unknown);
        assert_eq!(classify_shell_effect("unclosed 'quote"), ShellEffect::Unknown);
        assert_eq!(classify_shell_effect("rm -rf tmp && custom_binary"), ShellEffect::Destructive);
    }
}
