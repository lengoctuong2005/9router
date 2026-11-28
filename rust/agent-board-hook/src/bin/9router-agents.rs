use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process;

use agent_board_hook::cas::is_chronos_enabled;
use agent_board_hook::http::{percent_encode_query, request_api};
use agent_board_hook::json::{self, JsonValue};

const VERSION: &str = match option_env!("CARGO_PKG_VERSION") {
    Some(v) => v,
    None => "0.1.0",
};

#[derive(Debug, Clone, PartialEq, Eq)]
struct GlobalOpts {
    port: Option<String>,
    json: bool,
    agent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Command {
    Status {
        project: Option<String>,
        json: bool,
    },
    Who {
        path: String,
        project: Option<String>,
        json: bool,
    },
    Claim {
        paths: Vec<String>,
        intent: String,
        kind: String,
        scope: Option<String>,
        mode: Option<String>,
        session: Option<String>,
        project: Option<String>,
        lease: Option<i64>,
    },
    Release {
        paths: Vec<String>,
        kind: String,
        ready_for_review: bool,
        session: Option<String>,
    },
    Restore {
        id: String,
        only: Vec<String>,
        force: bool,
    },
    ShadowList {
        json: bool,
    },
    Audit {
        project: Option<String>,
        all_projects: bool,
        limit: i64,
        export: bool,
        json: bool,
    },
    Preset {
        name: String,
        project: Option<String>,
    },
    HandoffCreate {
        room: String,
        to: Option<String>,
        completed: String,
        remaining: String,
        dead_ends: String,
        verify_cmd: String,
        next_action: String,
        paths: Vec<String>,
        session: Option<String>,
    },
    HandoffAccept {
        room: String,
        session: Option<String>,
    },
    RoomOpen {
        topic: String,
        mode: String,
        project: Option<String>,
        members: Option<String>,
        session: Option<String>,
    },
    RoomPost {
        id: String,
        text: String,
        kind: String,
        title: Option<String>,
        tldr: Option<String>,
        mentions: Option<String>,
        refs: Option<String>,
        vote: Option<String>,
        session: Option<String>,
    },
    RoomRead {
        id: Option<String>,
        session: Option<String>,
        project: Option<String>,
        max_tokens: i64,
        no_mark_read: bool,
        json: bool,
    },
    RoomAck {
        id: String,
        message_id: i64,
        status: String,
        body: Option<String>,
        session: Option<String>,
    },
    RoomClose {
        id: String,
        decision: String,
        session: Option<String>,
        save_checkpoint: bool,
    },
    PromptsSessions {
        active: bool,
        json: bool,
    },
    PromptsShow {
        session_id: String,
        json: bool,
    },
    PromptsSearch {
        query: String,
        json: bool,
    },
    FlightList {
        limit: Option<i64>,
        json: bool,
    },
    FlightShow {
        session_id: String,
        limit: Option<i64>,
        offset: Option<i64>,
        json: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParseOutcome {
    Help(String),
    Version,
    Run(GlobalOpts, Command),
}

struct EnvLookup;

impl EnvLookup {
    fn get_port(explicit: Option<&str>) -> String {
        if let Some(p) = explicit {
            let trimmed = p.trim();
            if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
                return trimmed.to_string();
            }
        }
        for key in ["NINEROUTER_PORT", "PORT"] {
            if let Ok(val) = env::var(key) {
                let trimmed = val.trim();
                if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
                    return trimmed.to_string();
                }
            }
        }
        "20128".to_string()
    }

    fn default_session_id(explicit: Option<&str>, global_agent: Option<&str>) -> String {
        for cand in [explicit, global_agent] {
            if let Some(s) = cand {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.chars().take(128).collect();
                }
            }
        }
        for key in [
            "AGENT_BOARD_SESSION_ID",
            "CLAUDE_SESSION_ID",
            "GEMINI_SESSION_ID",
            "AGENT_ID",
        ] {
            if let Ok(val) = env::var(key) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return trimmed.chars().take(128).collect();
                }
            }
        }
        format!("cli-{}", parent_pid())
    }
}

#[cfg(unix)]
fn parent_pid() -> u32 {
    if let Ok(stat) = fs::read_to_string("/proc/self/stat") {
        if let Some(rparen) = stat.rfind(')') {
            let rest = stat[rparen + 1..].trim_start();
            let mut parts = rest.split_whitespace();
            let _state = parts.next();
            if let Some(ppid_str) = parts.next() {
                if let Ok(ppid) = ppid_str.parse::<u32>() {
                    return ppid;
                }
            }
        }
    }
    process::id()
}

#[cfg(not(unix))]
fn parent_pid() -> u32 {
    process::id()
}

fn find_project_root(cwd: &str) -> String {
    if cwd.is_empty() {
        return String::new();
    }
    let path = Path::new(cwd);
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    for ancestor in resolved.ancestors() {
        if ancestor.join(".git").exists() {
            return ancestor.to_string_lossy().into_owned();
        }
    }
    resolved.to_string_lossy().into_owned()
}

fn realpath_like(raw: &str) -> String {
    let p = Path::new(raw);
    if let Ok(canon) = fs::canonicalize(p) {
        return canon.to_string_lossy().into_owned();
    }
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
    };
    let mut normalized = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::Prefix(pre) => normalized.push(pre.as_os_str()),
            Component::RootDir => normalized.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(seg) => normalized.push(seg),
        }
    }
    let mut existing = normalized.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        if let Some(name) = existing.file_name() {
            tail.push(name.to_os_string());
        }
        match existing.parent() {
            Some(parent) => existing = parent,
            None => break,
        }
    }
    if let Ok(mut base) = fs::canonicalize(existing) {
        for seg in tail.into_iter().rev() {
            base.push(seg);
        }
        return base.to_string_lossy().into_owned();
    }
    normalized.to_string_lossy().into_owned()
}

fn top_help() -> String {
    [
        "usage: 9router-agents [-h] [-V] [--port PORT] [--json] [--agent ID] <command> ...",
        "",
        "9Router Agent Board CLI",
        "",
        "commands:",
        "  status              Show active agents, claims, conflicts, and rooms",
        "  who                 Check who is claiming or editing a path",
        "  claim               Claim one or more file paths",
        "  release             Release claimed paths",
        "  restore             Restore files from a shadow backup",
        "  shadow list         List shadow backups",
        "  audit               View audit log events",
        "  preset              Apply a board preset for the project",
        "  handoff create|accept  Structured handoff operations",
        "  room open|post|read|ack|close  Meeting room operations",
        "  prompts sessions|show|search   Prompt vault history operations",
        "  flight list|show               Flight recorder read operations",
    ]
    .join("\n")
}

fn sub_help(topic: &str) -> String {
    match topic {
        "status" => "usage: 9router-agents status [--project PATH] [--json]".to_string(),
        "who" => "usage: 9router-agents who PATH [--project PATH] [--json]".to_string(),
        "claim" => "usage: 9router-agents claim PATH [PATH ...] [--intent STR] [--kind planned|editing] [--scope file|glob|repo-lock] [--mode exclusive|shared-write|read-pin] [--session ID] [--project PATH] [--lease MIN]".to_string(),
        "release" => "usage: 9router-agents release [PATH ...] [--kind released|done] [--ready-for-review] [--session ID]".to_string(),
        "restore" => "usage: 9router-agents restore ID [--only PATH ...] [--force]".to_string(),
        "shadow" => "usage: 9router-agents shadow list [--json]".to_string(),
        "audit" => "usage: 9router-agents audit [--project PATH] [--all-projects] [--limit N] [--export] [--json]".to_string(),
        "preset" => "usage: 9router-agents preset {solo-fast,parallel-dev,strict-refactor,autonomous-swarm} [--project PATH]".to_string(),
        "handoff" => "usage: 9router-agents handoff {create,accept} ...".to_string(),
        "handoff create" => "usage: 9router-agents handoff create --room ID --completed STR --remaining STR --dead-ends STR --verify-cmd STR --next-action STR [--to ID] [--paths PATH ...] [--session ID]".to_string(),
        "handoff accept" => "usage: 9router-agents handoff accept --room ID [--session ID]".to_string(),
        "room" => "usage: 9router-agents room {open,post,read,ack,close} ...".to_string(),
        "room open" => "usage: 9router-agents room open --topic STR [--mode MODE] [--project PATH] [--members CSV] [--session ID]".to_string(),
        "room post" => "usage: 9router-agents room post ID TEXT [--kind KIND] [--title STR] [--tldr STR] [--mentions CSV] [--refs CSV] [--vote yes|no|abstain] [--session ID]".to_string(),
        "room read" => "usage: 9router-agents room read [ID] [--session ID] [--project PATH] [--max-tokens N] [--no-mark-read] [--json]".to_string(),
        "room ack" => "usage: 9router-agents room ack ID --message-id N [--status acknowledged|responded] [--body STR] [--session ID]".to_string(),
        "room close" => "usage: 9router-agents room close ID [--decision STR] [--session ID] [--save-checkpoint]".to_string(),
        "prompts" => "usage: 9router-agents prompts {sessions,show,search} ...".to_string(),
        "prompts sessions" => "usage: 9router-agents prompts sessions [--active] [--json]".to_string(),
        "prompts show" => "usage: 9router-agents prompts show SESSION_ID [--json]".to_string(),
        "prompts search" => "usage: 9router-agents prompts search QUERY [--json]".to_string(),
        "flight" => "usage: 9router-agents flight {list,show} ...".to_string(),
        "flight list" => "usage: 9router-agents flight list [--limit N] [--json]".to_string(),
        "flight show" => "usage: 9router-agents flight show SESSION_ID [--limit N] [--offset N] [--json]".to_string(),
        _ => top_help(),
    }
}

fn take_opt_val(args: &[String], idx: &mut usize, flag: &str) -> Result<String, String> {
    if let Some((_, val)) = args[*idx].split_once('=') {
        return Ok(val.to_string());
    }
    *idx += 1;
    if *idx >= args.len() {
        return Err(format!("argument {}: expected one argument", flag));
    }
    Ok(args[*idx].clone())
}

fn try_global_opt(
    args: &[String],
    idx: &mut usize,
    globals: &mut GlobalOpts,
) -> Result<bool, String> {
    let arg = args[*idx].as_str();
    let name = arg.split('=').next().unwrap_or(arg);
    match name {
        "--port" => {
            globals.port = Some(take_opt_val(args, idx, "--port")?);
            Ok(true)
        }
        "--json" if !arg.contains('=') => {
            globals.json = true;
            Ok(true)
        }
        "--agent" => {
            globals.agent = Some(take_opt_val(args, idx, "--agent")?);
            Ok(true)
        }
        _ => Ok(false),
    }
}

fn validate_choice(val: &str, choices: &[&str], flag: &str) -> Result<String, String> {
    if choices.contains(&val) {
        Ok(val.to_string())
    } else {
        Err(format!(
            "argument {}: invalid choice: '{}' (choose from {})",
            flag,
            val,
            choices.join(", ")
        ))
    }
}

fn parse_i64(val: &str, flag: &str) -> Result<i64, String> {
    val.parse::<i64>()
        .map_err(|_| format!("argument {}: invalid int value: '{}'", flag, val))
}

fn parse_args(args: &[String]) -> Result<ParseOutcome, String> {
    let mut globals = GlobalOpts {
        port: None,
        json: false,
        agent: None,
    };

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(ParseOutcome::Help(top_help()));
        }
        if a == "-V" || a == "--version" {
            return Ok(ParseOutcome::Version);
        }
        if try_global_opt(args, &mut i, &mut globals)? {
            i += 1;
            continue;
        }
        if a.starts_with('-') {
            return Err(format!("unrecognized arguments: {}", a));
        }
        break;
    }

    if i >= args.len() {
        return Err("the following arguments are required: command".to_string());
    }

    let cmd = args[i].as_str();
    i += 1;
    let rest = &args[i..];

    let parsed = match cmd {
        "status" => parse_status(rest, &mut globals)?,
        "who" => parse_who(rest, &mut globals)?,
        "claim" => parse_claim(rest, &mut globals)?,
        "release" => parse_release(rest, &mut globals)?,
        "restore" => parse_restore(rest, &mut globals)?,
        "shadow" => parse_shadow(rest, &mut globals)?,
        "audit" => parse_audit(rest, &mut globals)?,
        "preset" => parse_preset(rest, &mut globals)?,
        "handoff" => parse_handoff(rest, &mut globals)?,
        "room" => parse_room(rest, &mut globals)?,
        "prompts" => parse_prompts(rest, &mut globals)?,
        "flight" => parse_flight(rest, &mut globals)?,
        other => {
            return Err(format!(
                "invalid choice: '{}' (choose from status, who, claim, release, restore, shadow, audit, preset, handoff, room, prompts, flight)",
                other
            ));
        }
    };

    match parsed {
        Ok(c) => Ok(ParseOutcome::Run(globals, c)),
        Err(help_msg) => Ok(ParseOutcome::Help(help_msg)),
    }
}

fn parse_status(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut project = None;
    let mut json_flag = globals.json;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("status")));
        }
        if a == "-V" || a == "--version" {
            return Err("version".to_string());
        }
        if a == "--json" {
            json_flag = true;
            i += 1;
            continue;
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        let name = a.split('=').next().unwrap_or(a);
        match name {
            "--project" => project = Some(take_opt_val(args, &mut i, "--project")?),
            _ => return Err(format!("unrecognized arguments: {}", a)),
        }
        i += 1;
    }
    Ok(Ok(Command::Status {
        project,
        json: json_flag || globals.json,
    }))
}

fn parse_who(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut path: Option<String> = None;
    let mut project = None;
    let mut json_flag = globals.json;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("who")));
        }
        if a == "--json" {
            json_flag = true;
            i += 1;
            continue;
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        let name = a.split('=').next().unwrap_or(a);
        match name {
            "--project" => project = Some(take_opt_val(args, &mut i, "--project")?),
            _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
            _ => {
                if path.is_some() {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                path = Some(a.to_string());
            }
        }
        i += 1;
    }
    let path = path.ok_or_else(|| "the following arguments are required: path".to_string())?;
    Ok(Ok(Command::Who {
        path,
        project,
        json: json_flag || globals.json,
    }))
}

fn parse_claim(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut paths = Vec::new();
    let mut intent = String::new();
    let mut kind = "planned".to_string();
    let mut scope = None;
    let mut mode = None;
    let mut session = None;
    let mut project = None;
    let mut lease = None;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("claim")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        let name = a.split('=').next().unwrap_or(a);
        match name {
            "--intent" => intent = take_opt_val(args, &mut i, "--intent")?,
            "--kind" => {
                let v = take_opt_val(args, &mut i, "--kind")?;
                kind = validate_choice(&v, &["planned", "editing"], "--kind")?;
            }
            "--scope" => {
                let v = take_opt_val(args, &mut i, "--scope")?;
                scope = Some(validate_choice(&v, &["file", "glob", "repo-lock"], "--scope")?);
            }
            "--mode" => {
                let v = take_opt_val(args, &mut i, "--mode")?;
                mode = Some(validate_choice(
                    &v,
                    &["exclusive", "shared-write", "read-pin"],
                    "--mode",
                )?);
            }
            "--session" => session = Some(take_opt_val(args, &mut i, "--session")?),
            "--project" => project = Some(take_opt_val(args, &mut i, "--project")?),
            "--lease" => {
                let v = take_opt_val(args, &mut i, "--lease")?;
                lease = Some(parse_i64(&v, "--lease")?);
            }
            _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
            _ => paths.push(a.to_string()),
        }
        i += 1;
    }
    if paths.is_empty() {
        return Err("the following arguments are required: paths".to_string());
    }
    Ok(Ok(Command::Claim {
        paths,
        intent,
        kind,
        scope,
        mode,
        session,
        project,
        lease,
    }))
}

fn parse_release(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut paths = Vec::new();
    let mut kind = "released".to_string();
    let mut ready_for_review = false;
    let mut session = None;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("release")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        let name = a.split('=').next().unwrap_or(a);
        match name {
            "--kind" => {
                let v = take_opt_val(args, &mut i, "--kind")?;
                kind = validate_choice(&v, &["released", "done"], "--kind")?;
            }
            "--ready-for-review" if !a.contains('=') => ready_for_review = true,
            "--session" => session = Some(take_opt_val(args, &mut i, "--session")?),
            _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
            _ => paths.push(a.to_string()),
        }
        i += 1;
    }
    Ok(Ok(Command::Release {
        paths,
        kind,
        ready_for_review,
        session,
    }))
}

fn parse_restore(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut id: Option<String> = None;
    let mut only = Vec::new();
    let mut force = false;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("restore")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        match a {
            "--force" => {
                force = true;
                i += 1;
            }
            "--only" => {
                i += 1;
                let mut count = 0;
                while i < args.len() && !args[i].starts_with('-') {
                    only.push(args[i].clone());
                    count += 1;
                    i += 1;
                }
                if count == 0 {
                    return Err("argument --only: expected at least one argument".to_string());
                }
            }
            _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
            _ => {
                if id.is_some() {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                id = Some(a.to_string());
                i += 1;
            }
        }
    }
    let id = id.ok_or_else(|| "the following arguments are required: id".to_string())?;
    Ok(Ok(Command::Restore { id, only, force }))
}

fn parse_shadow(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    if args.is_empty() {
        return Err("the following arguments are required: shadow_command".to_string());
    }
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("shadow")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        break;
    }
    if i >= args.len() {
        return Err("the following arguments are required: shadow_command".to_string());
    }
    let sub = args[i].as_str();
    if sub != "list" {
        return Err(format!("invalid choice: '{}' (choose from list)", sub));
    }
    i += 1;
    let mut json_flag = globals.json;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("shadow")));
        }
        if a == "--json" {
            json_flag = true;
            i += 1;
            continue;
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        return Err(format!("unrecognized arguments: {}", a));
    }
    Ok(Ok(Command::ShadowList {
        json: json_flag || globals.json,
    }))
}

fn parse_audit(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut project = None;
    let mut all_projects = false;
    let mut limit = 50i64;
    let mut export = false;
    let mut json_flag = globals.json;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("audit")));
        }
        if a == "--json" {
            json_flag = true;
            i += 1;
            continue;
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        let name = a.split('=').next().unwrap_or(a);
        match name {
            "--project" => project = Some(take_opt_val(args, &mut i, "--project")?),
            "--all-projects" if !a.contains('=') => all_projects = true,
            "--limit" => {
                let v = take_opt_val(args, &mut i, "--limit")?;
                limit = parse_i64(&v, "--limit")?;
            }
            "--export" if !a.contains('=') => export = true,
            _ => return Err(format!("unrecognized arguments: {}", a)),
        }
        i += 1;
    }
    Ok(Ok(Command::Audit {
        project,
        all_projects,
        limit,
        export,
        json: json_flag || globals.json,
    }))
}

fn parse_preset(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut name: Option<String> = None;
    let mut project = None;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("preset")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        let flag = a.split('=').next().unwrap_or(a);
        match flag {
            "--project" => project = Some(take_opt_val(args, &mut i, "--project")?),
            _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
            _ => {
                if name.is_some() {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                name = Some(validate_choice(
                    a,
                    &[
                        "solo-fast",
                        "parallel-dev",
                        "strict-refactor",
                        "autonomous-swarm",
                    ],
                    "name",
                )?);
            }
        }
        i += 1;
    }
    let name = name.ok_or_else(|| "the following arguments are required: name".to_string())?;
    Ok(Ok(Command::Preset { name, project }))
}

fn parse_handoff(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("handoff")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        break;
    }
    if i >= args.len() {
        return Err("the following arguments are required: handoff_command".to_string());
    }
    let sub = args[i].as_str();
    let rest = &args[i + 1..];
    match sub {
        "create" => {
            let mut room = None;
            let mut to = None;
            let mut completed = None;
            let mut remaining = None;
            let mut dead_ends = None;
            let mut verify_cmd = None;
            let mut next_action = None;
            let mut paths = Vec::new();
            let mut session = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("handoff create")));
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                let flag = a.split('=').next().unwrap_or(a);
                match flag {
                    "--room" => room = Some(take_opt_val(rest, &mut j, "--room")?),
                    "--to" => to = Some(take_opt_val(rest, &mut j, "--to")?),
                    "--completed" => completed = Some(take_opt_val(rest, &mut j, "--completed")?),
                    "--remaining" => remaining = Some(take_opt_val(rest, &mut j, "--remaining")?),
                    "--dead-ends" => dead_ends = Some(take_opt_val(rest, &mut j, "--dead-ends")?),
                    "--verify-cmd" => verify_cmd = Some(take_opt_val(rest, &mut j, "--verify-cmd")?),
                    "--next-action" => {
                        next_action = Some(take_opt_val(rest, &mut j, "--next-action")?)
                    }
                    "--session" => session = Some(take_opt_val(rest, &mut j, "--session")?),
                    "--paths" if !a.contains('=') => {
                        j += 1;
                        while j < rest.len() && !rest[j].starts_with('-') {
                            paths.push(rest[j].clone());
                            j += 1;
                        }
                        continue;
                    }
                    _ => return Err(format!("unrecognized arguments: {}", a)),
                }
                j += 1;
            }
            let room = room.ok_or_else(|| "the following arguments are required: --room".to_string())?;
            let completed = completed
                .ok_or_else(|| "the following arguments are required: --completed".to_string())?;
            let remaining = remaining
                .ok_or_else(|| "the following arguments are required: --remaining".to_string())?;
            let dead_ends = dead_ends
                .ok_or_else(|| "the following arguments are required: --dead-ends".to_string())?;
            let verify_cmd = verify_cmd
                .ok_or_else(|| "the following arguments are required: --verify-cmd".to_string())?;
            let next_action = next_action
                .ok_or_else(|| "the following arguments are required: --next-action".to_string())?;
            Ok(Ok(Command::HandoffCreate {
                room,
                to,
                completed,
                remaining,
                dead_ends,
                verify_cmd,
                next_action,
                paths,
                session,
            }))
        }
        "accept" => {
            let mut room = None;
            let mut session = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("handoff accept")));
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                let flag = a.split('=').next().unwrap_or(a);
                match flag {
                    "--room" => room = Some(take_opt_val(rest, &mut j, "--room")?),
                    "--session" => session = Some(take_opt_val(rest, &mut j, "--session")?),
                    _ => return Err(format!("unrecognized arguments: {}", a)),
                }
                j += 1;
            }
            let room = room.ok_or_else(|| "the following arguments are required: --room".to_string())?;
            Ok(Ok(Command::HandoffAccept { room, session }))
        }
        other => Err(format!(
            "invalid choice: '{}' (choose from create, accept)",
            other
        )),
    }
}

fn parse_room(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("room")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        break;
    }
    if i >= args.len() {
        return Err("the following arguments are required: room_command".to_string());
    }
    let sub = args[i].as_str();
    let rest = &args[i + 1..];
    match sub {
        "open" => {
            let mut topic = None;
            let mut mode = "brainstorm".to_string();
            let mut project = None;
            let mut members = None;
            let mut session = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("room open")));
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                let flag = a.split('=').next().unwrap_or(a);
                match flag {
                    "--topic" => topic = Some(take_opt_val(rest, &mut j, "--topic")?),
                    "--mode" => {
                        let v = take_opt_val(rest, &mut j, "--mode")?;
                        mode = validate_choice(
                            &v,
                            &[
                                "brainstorm",
                                "review",
                                "decision",
                                "handoff",
                                "conflict-resolution",
                                "incident-triage",
                                "debate",
                                "planning",
                                "standup",
                            ],
                            "--mode",
                        )?;
                    }
                    "--project" => project = Some(take_opt_val(rest, &mut j, "--project")?),
                    "--members" => members = Some(take_opt_val(rest, &mut j, "--members")?),
                    "--session" => session = Some(take_opt_val(rest, &mut j, "--session")?),
                    _ => return Err(format!("unrecognized arguments: {}", a)),
                }
                j += 1;
            }
            let topic =
                topic.ok_or_else(|| "the following arguments are required: --topic".to_string())?;
            Ok(Ok(Command::RoomOpen {
                topic,
                mode,
                project,
                members,
                session,
            }))
        }
        "post" => {
            let mut id = None;
            let mut text = None;
            let mut kind = "note".to_string();
            let mut title = None;
            let mut tldr = None;
            let mut mentions = None;
            let mut refs = None;
            let mut vote = None;
            let mut session = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("room post")));
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                let flag = a.split('=').next().unwrap_or(a);
                match flag {
                    "--kind" => {
                        let v = take_opt_val(rest, &mut j, "--kind")?;
                        kind = validate_choice(
                            &v,
                            &[
                                "note",
                                "proposal",
                                "question",
                                "objection",
                                "vote",
                                "decision",
                                "handoff",
                                "info",
                                "critique",
                                "review",
                                "evidence",
                                "warning",
                                "blocker",
                                "summary",
                                "claim_request",
                                "conflict_report",
                                "test_result",
                            ],
                            "--kind",
                        )?;
                    }
                    "--title" => title = Some(take_opt_val(rest, &mut j, "--title")?),
                    "--tldr" => tldr = Some(take_opt_val(rest, &mut j, "--tldr")?),
                    "--mentions" => mentions = Some(take_opt_val(rest, &mut j, "--mentions")?),
                    "--refs" => refs = Some(take_opt_val(rest, &mut j, "--refs")?),
                    "--vote" => {
                        let v = take_opt_val(rest, &mut j, "--vote")?;
                        vote = Some(validate_choice(&v, &["yes", "no", "abstain"], "--vote")?);
                    }
                    "--session" => session = Some(take_opt_val(rest, &mut j, "--session")?),
                    _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
                    _ => {
                        if id.is_none() {
                            id = Some(a.to_string());
                        } else if text.is_none() {
                            text = Some(a.to_string());
                        } else {
                            return Err(format!("unrecognized arguments: {}", a));
                        }
                    }
                }
                j += 1;
            }
            let id = id.ok_or_else(|| "the following arguments are required: id".to_string())?;
            let text =
                text.ok_or_else(|| "the following arguments are required: text".to_string())?;
            Ok(Ok(Command::RoomPost {
                id,
                text,
                kind,
                title,
                tldr,
                mentions,
                refs,
                vote,
                session,
            }))
        }
        "read" => {
            let mut id = None;
            let mut session = None;
            let mut project = None;
            let mut max_tokens = 600i64;
            let mut no_mark_read = false;
            let mut json_flag = globals.json;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("room read")));
                }
                if a == "--json" {
                    json_flag = true;
                    j += 1;
                    continue;
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                let flag = a.split('=').next().unwrap_or(a);
                match flag {
                    "--session" => session = Some(take_opt_val(rest, &mut j, "--session")?),
                    "--project" => project = Some(take_opt_val(rest, &mut j, "--project")?),
                    "--max-tokens" => {
                        let v = take_opt_val(rest, &mut j, "--max-tokens")?;
                        max_tokens = parse_i64(&v, "--max-tokens")?;
                    }
                    "--no-mark-read" if !a.contains('=') => no_mark_read = true,
                    _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
                    _ => {
                        if id.is_some() {
                            return Err(format!("unrecognized arguments: {}", a));
                        }
                        id = Some(a.to_string());
                    }
                }
                j += 1;
            }
            Ok(Ok(Command::RoomRead {
                id,
                session,
                project,
                max_tokens,
                no_mark_read,
                json: json_flag || globals.json,
            }))
        }
        "ack" => {
            let mut id = None;
            let mut message_id = None;
            let mut status = "acknowledged".to_string();
            let mut body = None;
            let mut session = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("room ack")));
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                let flag = a.split('=').next().unwrap_or(a);
                match flag {
                    "--message-id" => {
                        let v = take_opt_val(rest, &mut j, "--message-id")?;
                        message_id = Some(parse_i64(&v, "--message-id")?);
                    }
                    "--status" => {
                        let v = take_opt_val(rest, &mut j, "--status")?;
                        status = validate_choice(&v, &["acknowledged", "responded"], "--status")?;
                    }
                    "--body" => body = Some(take_opt_val(rest, &mut j, "--body")?),
                    "--session" => session = Some(take_opt_val(rest, &mut j, "--session")?),
                    _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
                    _ => {
                        if id.is_some() {
                            return Err(format!("unrecognized arguments: {}", a));
                        }
                        id = Some(a.to_string());
                    }
                }
                j += 1;
            }
            let id = id.ok_or_else(|| "the following arguments are required: id".to_string())?;
            let message_id = message_id
                .ok_or_else(|| "the following arguments are required: --message-id".to_string())?;
            Ok(Ok(Command::RoomAck {
                id,
                message_id,
                status,
                body,
                session,
            }))
        }
        "close" => {
            let mut id = None;
            let mut decision = String::new();
            let mut session = None;
            let mut save_checkpoint = false;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("room close")));
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                let flag = a.split('=').next().unwrap_or(a);
                match flag {
                    "--decision" => decision = take_opt_val(rest, &mut j, "--decision")?,
                    "--session" => session = Some(take_opt_val(rest, &mut j, "--session")?),
                    "--save-checkpoint" if !a.contains('=') => save_checkpoint = true,
                    _ if a.starts_with('-') => return Err(format!("unrecognized arguments: {}", a)),
                    _ => {
                        if id.is_some() {
                            return Err(format!("unrecognized arguments: {}", a));
                        }
                        id = Some(a.to_string());
                    }
                }
                j += 1;
            }
            let id = id.ok_or_else(|| "the following arguments are required: id".to_string())?;
            Ok(Ok(Command::RoomClose {
                id,
                decision,
                session,
                save_checkpoint,
            }))
        }
        other => Err(format!(
            "invalid choice: '{}' (choose from open, post, read, ack, close)",
            other
        )),
    }
}

fn parse_prompts(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("prompts")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        break;
    }
    if i >= args.len() {
        return Err("the following arguments are required: prompts_command".to_string());
    }
    let sub = args[i].as_str();
    let rest = &args[i + 1..];
    match sub {
        "sessions" => {
            let mut active = false;
            let mut json_flag = globals.json;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("prompts sessions")));
                }
                if a == "--json" {
                    json_flag = true;
                    j += 1;
                    continue;
                }
                if a == "--active" {
                    active = true;
                    j += 1;
                    continue;
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                return Err(format!("unrecognized arguments: {}", a));
            }
            Ok(Ok(Command::PromptsSessions {
                active,
                json: json_flag || globals.json,
            }))
        }
        "show" => {
            let mut session_id: Option<String> = None;
            let mut json_flag = globals.json;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("prompts show")));
                }
                if a == "--json" {
                    json_flag = true;
                    j += 1;
                    continue;
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                if a.starts_with('-') {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                if session_id.is_some() {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                session_id = Some(a.to_string());
                j += 1;
            }
            let session_id = session_id
                .ok_or_else(|| "the following arguments are required: session_id".to_string())?;
            Ok(Ok(Command::PromptsShow {
                session_id,
                json: json_flag || globals.json,
            }))
        }
        "search" => {
            let mut query_parts: Vec<String> = Vec::new();
            let mut json_flag = globals.json;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("prompts search")));
                }
                if a == "--json" {
                    json_flag = true;
                    j += 1;
                    continue;
                }
                if try_global_opt(rest, &mut j, globals)? {
                    j += 1;
                    continue;
                }
                if a.starts_with('-') {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                query_parts.push(a.to_string());
                j += 1;
            }
            if query_parts.is_empty() {
                return Err("the following arguments are required: query".to_string());
            }
            Ok(Ok(Command::PromptsSearch {
                query: query_parts.join(" "),
                json: json_flag || globals.json,
            }))
        }
        other => Err(format!(
            "invalid choice: '{}' (choose from sessions, show, search)",
            other
        )),
    }
}

fn parse_flight(
    args: &[String],
    globals: &mut GlobalOpts,
) -> Result<Result<Command, String>, String> {
    if args.is_empty() {
        return Err("the following arguments are required: flight_command".to_string());
    }
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(Err(sub_help("flight")));
        }
        if try_global_opt(args, &mut i, globals)? {
            i += 1;
            continue;
        }
        break;
    }
    if i >= args.len() {
        return Err("the following arguments are required: flight_command".to_string());
    }
    let sub = args[i].as_str();
    let rest = &args[i + 1..];
    match sub {
        "list" => {
            let mut limit: Option<i64> = None;
            let mut json_flag = globals.json;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                let name = a.split('=').next().unwrap_or(a);
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("flight list")));
                } else if a == "--json" && !a.contains('=') {
                    json_flag = true;
                } else if name == "--limit" {
                    let v = take_opt_val(rest, &mut j, "--limit")?;
                    let n = parse_i64(&v, "--limit")?;
                    if n <= 0 {
                        return Err("argument --limit: must be positive".to_string());
                    }
                    limit = Some(n.min(100));
                } else if try_global_opt(rest, &mut j, globals)? {
                } else {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                j += 1;
            }
            Ok(Ok(Command::FlightList {
                limit,
                json: json_flag || globals.json,
            }))
        }
        "show" => {
            let mut session_id: Option<String> = None;
            let mut limit: Option<i64> = None;
            let mut offset: Option<i64> = None;
            let mut json_flag = globals.json;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                let name = a.split('=').next().unwrap_or(a);
                if a == "-h" || a == "--help" {
                    return Ok(Err(sub_help("flight show")));
                } else if a == "--json" && !a.contains('=') {
                    json_flag = true;
                } else if name == "--limit" {
                    let v = take_opt_val(rest, &mut j, "--limit")?;
                    let n = parse_i64(&v, "--limit")?;
                    if n <= 0 {
                        return Err("argument --limit: must be positive".to_string());
                    }
                    limit = Some(n.min(100));
                } else if name == "--offset" {
                    let v = take_opt_val(rest, &mut j, "--offset")?;
                    let n = parse_i64(&v, "--offset")?;
                    if n < 0 {
                        return Err("argument --offset: must be non-negative".to_string());
                    }
                    offset = Some(n);
                } else if try_global_opt(rest, &mut j, globals)? {
                } else if a.starts_with('-') {
                    return Err(format!("unrecognized arguments: {}", a));
                } else if session_id.is_none() {
                    session_id = Some(a.to_string());
                } else {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                j += 1;
            }
            let session_id =
                session_id.ok_or_else(|| "the following arguments are required: session_id".to_string())?;
            Ok(Ok(Command::FlightShow {
                session_id,
                limit,
                offset,
                json: json_flag || globals.json,
            }))
        }
        other => Err(format!(
            "invalid choice: '{}' (choose from list, show)",
            other
        )),
    }
}

fn split_csv(raw: &str) -> Vec<JsonValue> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(JsonValue::str_val)
        .collect()
}

fn build_request(
    cmd: &Command,
    globals: &GlobalOpts,
    cwd: &str,
) -> (&'static str, String, Option<JsonValue>) {
    match cmd {
        Command::Status { project, .. } => {
            let query = match project {
                Some(p) => format!("?projectRoot={}", percent_encode_query(&realpath_like(p))),
                None => String::new(),
            };
            ("GET", format!("/api/native-agents{}", query), None)
        }
        Command::Who { path, project, .. } => {
            let project_root = match project {
                Some(p) => realpath_like(p),
                None => find_project_root(cwd),
            };
            let payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("conflict.check")),
                ("path", JsonValue::str_val(realpath_like(path))),
                ("cwd", JsonValue::str_val(cwd)),
                ("projectRoot", JsonValue::str_val(project_root)),
            ]);
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::Claim {
            paths,
            intent,
            kind,
            scope,
            mode,
            session,
            project,
            lease,
        } => {
            let project_root = match project {
                Some(p) => realpath_like(p),
                None => find_project_root(cwd),
            };
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let path_vals = paths
                .iter()
                .map(|p| JsonValue::str_val(realpath_like(p)))
                .collect();
            let mut payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("claim.add")),
                ("sessionId", JsonValue::str_val(session_id)),
                ("paths", JsonValue::Array(path_vals)),
                ("kind", JsonValue::str_val(kind)),
                ("intent", JsonValue::str_val(intent)),
                ("cwd", JsonValue::str_val(cwd)),
                ("projectRoot", JsonValue::str_val(project_root)),
            ]);
            if let Some(l) = lease {
                payload.set("leaseMinutes", JsonValue::int(*l));
            }
            if let Some(s) = scope {
                payload.set("scope", JsonValue::str_val(s));
            }
            if let Some(m) = mode {
                payload.set("mode", JsonValue::str_val(m));
            }
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::Release {
            paths,
            kind,
            ready_for_review,
            session,
        } => {
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let path_vals = paths
                .iter()
                .map(|p| JsonValue::str_val(realpath_like(p)))
                .collect();
            let mut payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("claim.release")),
                ("sessionId", JsonValue::str_val(session_id)),
                ("paths", JsonValue::Array(path_vals)),
                ("kind", JsonValue::str_val(kind)),
            ]);
            if *ready_for_review {
                payload.set("readyForReview", JsonValue::Bool(true));
            }
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::Restore { id, only, .. } => {
            let mut payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("shadow.restore")),
                ("id", JsonValue::str_val(id)),
            ]);
            if !only.is_empty() {
                let only_vals = only
                    .iter()
                    .map(|p| JsonValue::str_val(realpath_like(p)))
                    .collect();
                payload.set("onlyPaths", JsonValue::Array(only_vals));
            }
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::ShadowList { .. } => {
            let payload = JsonValue::obj(vec![("action", JsonValue::str_val("shadow.list"))]);
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::Audit {
            project,
            all_projects,
            limit,
            export,
            ..
        } => {
            let action = if *export { "audit.export" } else { "audit.list" };
            let mut payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val(action)),
                ("limit", JsonValue::int(*limit)),
            ]);
            if let Some(p) = project {
                payload.set("projectRoot", JsonValue::str_val(realpath_like(p)));
            } else if !all_projects {
                payload.set("projectRoot", JsonValue::str_val(find_project_root(cwd)));
            }
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::Preset { name, project } => {
            let project_root = match project {
                Some(p) => realpath_like(p),
                None => find_project_root(cwd),
            };
            let payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("settings.preset")),
                ("preset", JsonValue::str_val(name)),
                ("projectRoot", JsonValue::str_val(project_root)),
            ]);
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::HandoffCreate {
            room,
            to,
            completed,
            remaining,
            dead_ends,
            verify_cmd,
            next_action,
            paths,
            session,
        } => {
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let ticket = JsonValue::obj(vec![
                ("completed", JsonValue::str_val(completed)),
                ("remaining", JsonValue::str_val(remaining)),
                ("dead_ends", JsonValue::str_val(dead_ends)),
                ("verify_cmd", JsonValue::str_val(verify_cmd)),
                ("next_action", JsonValue::str_val(next_action)),
            ]);
            let mut payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("handoff.create")),
                ("roomId", JsonValue::str_val(room)),
                ("from", JsonValue::str_val(session_id)),
                ("ticket", ticket),
            ]);
            if let Some(t) = to {
                if !t.is_empty() {
                    payload.set("to", JsonValue::str_val(t));
                }
            }
            if !paths.is_empty() {
                let path_vals = paths
                    .iter()
                    .map(|p| JsonValue::str_val(realpath_like(p)))
                    .collect();
                payload.set("paths", JsonValue::Array(path_vals));
            }
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::HandoffAccept { room, session } => {
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("handoff.accept")),
                ("roomId", JsonValue::str_val(room)),
                ("sessionId", JsonValue::str_val(session_id)),
            ]);
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::RoomOpen {
            topic,
            mode,
            project,
            members,
            session,
        } => {
            let project_root = match project {
                Some(p) => realpath_like(p),
                None => find_project_root(cwd),
            };
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let member_vals = members.as_deref().map(split_csv).unwrap_or_default();
            let payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("room.create")),
                ("topic", JsonValue::str_val(topic)),
                ("mode", JsonValue::str_val(mode)),
                ("projectRoot", JsonValue::str_val(project_root)),
                ("cwd", JsonValue::str_val(cwd)),
                ("createdBy", JsonValue::str_val(session_id)),
                ("members", JsonValue::Array(member_vals)),
            ]);
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::RoomPost {
            id,
            text,
            kind,
            title,
            tldr,
            mentions,
            refs,
            vote,
            session,
        } => {
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let ref_vals = refs.as_deref().map(split_csv).unwrap_or_default();
            let mut payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("room.post")),
                ("roomId", JsonValue::str_val(id)),
                ("from", JsonValue::str_val(session_id)),
                ("kind", JsonValue::str_val(kind)),
                ("body", JsonValue::str_val(text)),
                ("refs", JsonValue::Array(ref_vals)),
            ]);
            if let Some(t) = title {
                if !t.is_empty() {
                    payload.set("title", JsonValue::str_val(t));
                }
            }
            if let Some(t) = tldr {
                if !t.is_empty() {
                    payload.set("tldr", JsonValue::str_val(t));
                }
            }
            if let Some(m) = mentions {
                if !m.is_empty() {
                    payload.set("mentions", JsonValue::Array(split_csv(m)));
                }
            }
            if let Some(v) = vote {
                if !v.is_empty() {
                    payload.set("vote", JsonValue::str_val(v));
                }
            }
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::RoomRead {
            id,
            session,
            project,
            max_tokens,
            no_mark_read,
            ..
        } => {
            let project_root = match project {
                Some(p) => realpath_like(p),
                None => find_project_root(cwd),
            };
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let mut payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("room.read")),
                ("sessionId", JsonValue::str_val(session_id)),
                ("projectRoot", JsonValue::str_val(project_root)),
                ("cwd", JsonValue::str_val(cwd)),
                ("maxTokens", JsonValue::int(*max_tokens)),
                ("markAsRead", JsonValue::Bool(!no_mark_read)),
            ]);
            if let Some(rid) = id {
                if !rid.is_empty() {
                    payload.set("roomId", JsonValue::str_val(rid));
                }
            }
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::RoomAck {
            id,
            message_id,
            status,
            body,
            session,
        } => {
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let payload = if status == "responded" {
                let text = body
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("responded");
                JsonValue::obj(vec![
                    ("action", JsonValue::str_val("room.respond")),
                    ("roomId", JsonValue::str_val(id)),
                    ("messageId", JsonValue::int(*message_id)),
                    ("sessionId", JsonValue::str_val(session_id)),
                    ("body", JsonValue::str_val(text)),
                ])
            } else {
                JsonValue::obj(vec![
                    ("action", JsonValue::str_val("room.ack")),
                    ("roomId", JsonValue::str_val(id)),
                    ("messageId", JsonValue::int(*message_id)),
                    ("sessionId", JsonValue::str_val(session_id)),
                ])
            };
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::RoomClose {
            id,
            decision,
            session,
            save_checkpoint,
        } => {
            let session_id =
                EnvLookup::default_session_id(session.as_deref(), globals.agent.as_deref());
            let payload = JsonValue::obj(vec![
                ("action", JsonValue::str_val("room.close")),
                ("roomId", JsonValue::str_val(id)),
                ("decision", JsonValue::str_val(decision)),
                ("closedBy", JsonValue::str_val(session_id)),
                ("saveCheckpoint", JsonValue::Bool(*save_checkpoint)),
            ]);
            ("POST", "/api/native-agents".to_string(), Some(payload))
        }
        Command::PromptsSessions { active, .. } => {
            let query = if *active {
                "?view=sessions&activeOnly=1"
            } else {
                "?view=sessions"
            };
            ("GET", format!("/api/native-prompts{}", query), None)
        }
        Command::PromptsShow { session_id, .. } => {
            let path = format!(
                "/api/native-prompts?sessionId={}",
                percent_encode_query(session_id)
            );
            ("GET", path, None)
        }
        Command::PromptsSearch { query, .. } => {
            let path = format!(
                "/api/native-prompts?view=sessions&q={}",
                percent_encode_query(query)
            );
            ("GET", path, None)
        }
        Command::FlightList { limit, .. } => {
            let path = match limit {
                Some(n) => format!("/api/flight-recorder?limit={}", (*n).clamp(1, 100)),
                None => "/api/flight-recorder".to_string(),
            };
            ("GET", path, None)
        }
        Command::FlightShow {
            session_id,
            limit,
            offset,
            ..
        } => {
            let path = format!(
                "/api/flight-recorder?sessionId={}&limit={}&offset={}",
                percent_encode_query(session_id),
                limit.unwrap_or(50).clamp(1, 100),
                offset.unwrap_or(0).max(0)
            );
            ("GET", path, None)
        }
    }
}

fn format_json_pretty(val: &JsonValue, level: usize, out: &mut String) {
    match val {
        JsonValue::Array(items) if !items.is_empty() => {
            out.push_str("[\n");
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push_str(",\n");
                }
                for _ in 0..(level + 1) * 2 {
                    out.push(' ');
                }
                format_json_pretty(item, level + 1, out);
            }
            out.push('\n');
            for _ in 0..level * 2 {
                out.push(' ');
            }
            out.push(']');
        }
        JsonValue::Object(entries) if !entries.is_empty() => {
            out.push_str("{\n");
            for (idx, (k, v)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push_str(",\n");
                }
                for _ in 0..(level + 1) * 2 {
                    out.push(' ');
                }
                out.push_str(&JsonValue::str_val(k).serialize());
                out.push_str(": ");
                format_json_pretty(v, level + 1, out);
            }
            out.push('\n');
            for _ in 0..level * 2 {
                out.push(' ');
            }
            out.push('}');
        }
        other => out.push_str(&other.serialize()),
    }
}

fn pretty_json(val: &JsonValue) -> String {
    let mut out = String::new();
    format_json_pretty(val, 0, &mut out);
    out
}

fn str_field<'a>(obj: &'a JsonValue, key: &str) -> &'a str {
    obj.get(key).and_then(JsonValue::as_str).unwrap_or("")
}

fn format_output(cmd: &Command, data: &JsonValue) -> String {
    match cmd {
        Command::Status { json: true, .. }
        | Command::Who { json: true, .. }
        | Command::ShadowList { json: true }
        | Command::RoomRead { json: true, .. }
        | Command::PromptsSessions { json: true, .. }
        | Command::PromptsShow { json: true, .. }
        | Command::PromptsSearch { json: true, .. }
        | Command::FlightList { json: true, .. }
        | Command::FlightShow { json: true, .. } => pretty_json(data),
        Command::Audit {
            json, export, ..
        } if *json || *export => pretty_json(data),
        Command::Claim { .. }
        | Command::Release { .. }
        | Command::Restore { .. }
        | Command::Preset { .. }
        | Command::HandoffCreate { .. }
        | Command::HandoffAccept { .. }
        | Command::RoomOpen { .. }
        | Command::RoomPost { .. }
        | Command::RoomAck { .. }
        | Command::RoomClose { .. } => pretty_json(data),
        Command::Status { json: false, .. } => {
            let agents = data.get("agents").and_then(JsonValue::as_array).unwrap_or(&[]);
            let claim_rows = data
                .get("claims")
                .and_then(|c| c.get("claims"))
                .and_then(JsonValue::as_array)
                .unwrap_or(&[]);
            let conflicts = data
                .get("conflicts")
                .and_then(JsonValue::as_array)
                .unwrap_or(&[]);
            let rooms = data.get("rooms").and_then(JsonValue::as_array).unwrap_or(&[]);
            let mut out = format!(
                "Agents: {} | Claims: {} | Conflicts: {} | Rooms: {}",
                agents.len(),
                claim_rows.len(),
                conflicts.len(),
                rooms.len()
            );
            for a in agents {
                let sid = a
                    .get("session_id")
                    .or_else(|| a.get("sessionId"))
                    .and_then(JsonValue::as_str)
                    .unwrap_or("");
                let harness = a
                    .get("harness")
                    .and_then(JsonValue::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("other");
                let status = a
                    .get("status")
                    .and_then(JsonValue::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("active");
                let task = str_field(a, "task");
                let _ = write!(out, "\n  - {} [{}] ({}): {}", sid, harness, status, task);
            }
            for c in conflicts {
                let _ = write!(
                    out,
                    "\n  ! CONFLICT {}: {} ({})",
                    str_field(c, "path"),
                    str_field(c, "reason"),
                    str_field(c, "otherSessionId")
                );
            }
            out
        }
        Command::Who { path, json: false, .. } => {
            let items = if data.as_object().is_some() {
                data.get("conflicts").and_then(JsonValue::as_array)
            } else {
                data.as_array()
            };
            let items = items.unwrap_or(&[]);
            if items.is_empty() {
                return format!("No active claims or recent edits for {}", realpath_like(path));
            }
            items
                .iter()
                .map(|item| {
                    let harness = item
                        .get("otherHarness")
                        .and_then(JsonValue::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("other");
                    let severity = item
                        .get("severity")
                        .and_then(JsonValue::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("medium");
                    format!(
                        "{}: {} by {} [{}] ({})",
                        str_field(item, "path"),
                        str_field(item, "reason"),
                        str_field(item, "otherSessionId"),
                        harness,
                        severity
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Command::ShadowList { json: false } => {
            let backups = if data.as_object().is_some() {
                data.get("backups").and_then(JsonValue::as_array)
            } else {
                data.as_array()
            };
            let backups = backups.unwrap_or(&[]);
            if backups.is_empty() {
                return "No shadow backups found.".to_string();
            }
            backups
                .iter()
                .map(|b| {
                    let files_len = b.get("files").and_then(JsonValue::as_array).map_or(0, |f| f.len());
                    format!(
                        "{}  date={}  files={}",
                        str_field(b, "id"),
                        str_field(b, "date"),
                        files_len
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Command::Audit { .. } => {
            let events = if data.as_object().is_some() {
                data.get("events").and_then(JsonValue::as_array)
            } else {
                data.as_array()
            };
            let events = events.unwrap_or(&[]);
            if events.is_empty() {
                return "No audit events.".to_string();
            }
            events
                .iter()
                .map(|ev| {
                    let sid = ev
                        .get("session_id")
                        .and_then(JsonValue::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("-");
                    format!(
                        "[{}] {} by {} (session={})",
                        ev.get("ts").map(JsonValue::to_string_value).unwrap_or_default(),
                        str_field(ev, "action"),
                        str_field(ev, "actor"),
                        sid
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Command::RoomRead { json: false, .. } => {
            let text = data
                .get("text")
                .and_then(JsonValue::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("No unread messages.");
            text.to_string()
        }
        Command::PromptsSessions { json: false, .. }
        | Command::PromptsSearch { json: false, .. } => {
            let sessions = data
                .get("sessions")
                .and_then(JsonValue::as_array)
                .unwrap_or(&[]);
            if sessions.is_empty() {
                return "No prompt sessions found.".to_string();
            }
            sessions
                .iter()
                .map(|s| {
                    let sid = str_field(s, "session_id");
                    let client = str_field(s, "client");
                    let count = s.get("prompt_count").and_then(JsonValue::as_i64).unwrap_or(0);
                    let title = str_field(s, "title");
                    let active_tag = if s.get("isActive").and_then(JsonValue::as_bool).unwrap_or(false) {
                        " [active]"
                    } else {
                        ""
                    };
                    format!("{} [{}]{} ({} prompts): {}", sid, client, active_tag, count, title)
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Command::PromptsShow { json: false, .. } => {
            let entries = data
                .get("entries")
                .and_then(JsonValue::as_array)
                .unwrap_or(&[]);
            if entries.is_empty() {
                return "No prompt entries found.".to_string();
            }
            entries
                .iter()
                .map(|e| {
                    let seq = e.get("seq").and_then(JsonValue::as_i64).unwrap_or(0);
                    let text = str_field(e, "prompt_text");
                    format!("#{}\n{}", seq, text)
                })
                .collect::<Vec<_>>()
                .join("\n\n")
        }
        Command::FlightList { json: false, .. } => {
            let sessions = data
                .get("sessions")
                .and_then(JsonValue::as_array)
                .unwrap_or(&[]);
            if sessions.is_empty() {
                return "No flight sessions found.".to_string();
            }
            sessions
                .iter()
                .map(|s| {
                    let sid = s
                        .get("sessionId")
                        .or_else(|| s.get("id"))
                        .and_then(JsonValue::as_str)
                        .unwrap_or("");
                    let status = str_field(s, "status");
                    let source = s
                        .get("harness")
                        .or_else(|| s.get("client"))
                        .or_else(|| s.get("source"))
                        .and_then(JsonValue::as_str)
                        .unwrap_or("-");
                    let count = s.get("eventCount").and_then(JsonValue::as_i64).unwrap_or(0);
                    let title = str_field(s, "title");
                    format!("{} [{}] status={} events={} {}", sid, source, status, count, title)
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Command::FlightShow { json: false, .. } => {
            let events = data
                .get("events")
                .and_then(JsonValue::as_array)
                .unwrap_or(&[]);
            if events.is_empty() {
                return "No flight events found.".to_string();
            }
            events
                .iter()
                .map(|e| {
                    let seq = e
                        .get("seq")
                        .or_else(|| e.get("id"))
                        .map(JsonValue::to_string_value)
                        .unwrap_or_default();
                    let ts = e
                        .get("timestamp")
                        .or_else(|| e.get("ts"))
                        .and_then(JsonValue::as_str)
                        .unwrap_or("");
                    let kind = e
                        .get("eventType")
                        .or_else(|| e.get("type"))
                        .or_else(|| e.get("kind"))
                        .and_then(JsonValue::as_str)
                        .unwrap_or("event");
                    let tool = str_field(e, "toolName");
                    let status = str_field(e, "status");
                    let summary = str_field(e, "summary");
                    format!("#{} [{}] {} tool={} status={} {}", seq, ts, kind, tool, status, summary)
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
    }
}

fn execute_request(
    method: &str,
    path_with_query: &str,
    body: Option<&JsonValue>,
    port: &str,
) -> Result<JsonValue, String> {
    let (status, raw) = request_api(method, path_with_query, body, port, 3000)
        .map_err(|e| format!("Connection failed: {}", e))?;
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {}: {}", status, raw));
    }
    if raw.trim().is_empty() {
        return Ok(JsonValue::Object(Vec::new()));
    }
    json::parse(&raw).map_err(|_| "Invalid JSON response".to_string())
}

fn main() {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let outcome = match parse_args(&raw_args) {
        Ok(o) => o,
        Err(msg) => {
            eprintln!("error: {}", msg);
            process::exit(2);
        }
    };
    match outcome {
        ParseOutcome::Help(text) => {
            println!("{}", text);
        }
        ParseOutcome::Version => {
            println!("9router-agents {}", VERSION);
        }
        ParseOutcome::Run(globals, cmd) => {
            if matches!(cmd, Command::FlightList { .. } | Command::FlightShow { .. })
                && !is_chronos_enabled()
            {
                eprintln!("CHRONOS_ENABLED=1 is required for flight commands");
                process::exit(1);
            }
            let cwd = env::current_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            let port = EnvLookup::get_port(globals.port.as_deref());
            let (method, path_with_query, body) = build_request(&cmd, &globals, &cwd);
            match execute_request(method, &path_with_query, body.as_ref(), &port) {
                Ok(data) => println!("{}", format_output(&cmd, &data)),
                Err(err) => {
                    eprintln!("{}", err);
                    process::exit(1);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| (*x).to_string()).collect()
    }

    #[test]
    fn parses_version_and_help() {
        assert_eq!(parse_args(&s(&["--version"])), Ok(ParseOutcome::Version));
        assert_eq!(parse_args(&s(&["-V"])), Ok(ParseOutcome::Version));
        assert!(matches!(parse_args(&s(&["--help"])), Ok(ParseOutcome::Help(_))));
        assert!(matches!(
            parse_args(&s(&["room", "open", "-h"])),
            Ok(ParseOutcome::Help(_))
        ));
    }

    #[test]
    fn parses_global_flags_and_status() {
        let res = parse_args(&s(&["--port", "20999", "--json", "status", "--project", "/tmp"]));
        assert_eq!(
            res,
            Ok(ParseOutcome::Run(
                GlobalOpts {
                    port: Some("20999".to_string()),
                    json: true,
                    agent: None,
                },
                Command::Status {
                    project: Some("/tmp".to_string()),
                    json: true,
                }
            ))
        );
    }

    #[test]
    fn builds_who_and_claim_payloads() {
        let globals = GlobalOpts {
            port: None,
            json: false,
            agent: Some("agent-test".to_string()),
        };
        let who = Command::Who {
            path: "/tmp/demo.rs".to_string(),
            project: Some("/tmp".to_string()),
            json: false,
        };
        let (method, path, body) = build_request(&who, &globals, "/tmp");
        assert_eq!(method, "POST");
        assert_eq!(path, "/api/native-agents");
        let body = body.unwrap();
        assert_eq!(body.get("action").and_then(JsonValue::as_str), Some("conflict.check"));
        assert_eq!(body.get("cwd").and_then(JsonValue::as_str), Some("/tmp"));

        let claim = Command::Claim {
            paths: s(&["/tmp/a.rs", "/tmp/b.rs"]),
            intent: "edit".to_string(),
            kind: "editing".to_string(),
            scope: Some("file".to_string()),
            mode: Some("exclusive".to_string()),
            session: None,
            project: Some("/tmp".to_string()),
            lease: Some(15),
        };
        let (_, _, body) = build_request(&claim, &globals, "/tmp");
        let body = body.unwrap();
        assert_eq!(body.get("action").and_then(JsonValue::as_str), Some("claim.add"));
        assert_eq!(body.get("sessionId").and_then(JsonValue::as_str), Some("agent-test"));
        assert_eq!(body.get("leaseMinutes").and_then(JsonValue::as_i64), Some(15));
        assert_eq!(body.get("mode").and_then(JsonValue::as_str), Some("exclusive"));
    }

    #[test]
    fn builds_room_and_handoff_payloads() {
        let globals = GlobalOpts {
            port: None,
            json: false,
            agent: Some("sess-1".to_string()),
        };
        let open = Command::RoomOpen {
            topic: "sync".to_string(),
            mode: "review".to_string(),
            project: Some("/tmp".to_string()),
            members: Some("a, b ,".to_string()),
            session: None,
        };
        let (_, _, open_body) = build_request(&open, &globals, "/tmp");
        let open_body = open_body.unwrap();
        assert_eq!(open_body.get("action").and_then(JsonValue::as_str), Some("room.create"));
        assert_eq!(
            open_body.get("members").and_then(JsonValue::as_array).map(|a| a.len()),
            Some(2)
        );

        let ack = Command::RoomAck {
            id: "r1".to_string(),
            message_id: 42,
            status: "responded".to_string(),
            body: Some("  ".to_string()),
            session: None,
        };
        let (_, _, ack_body) = build_request(&ack, &globals, "/tmp");
        let ack_body = ack_body.unwrap();
        assert_eq!(ack_body.get("action").and_then(JsonValue::as_str), Some("room.respond"));
        assert_eq!(ack_body.get("body").and_then(JsonValue::as_str), Some("responded"));

        let handoff = Command::HandoffCreate {
            room: "r1".to_string(),
            to: Some("sess-2".to_string()),
            completed: "done".to_string(),
            remaining: "test".to_string(),
            dead_ends: "none".to_string(),
            verify_cmd: "cargo test".to_string(),
            next_action: "run".to_string(),
            paths: s(&["/tmp/x.rs"]),
            session: None,
        };
        let (_, _, ho_body) = build_request(&handoff, &globals, "/tmp");
        let ho_body = ho_body.unwrap();
        assert_eq!(ho_body.get("action").and_then(JsonValue::as_str), Some("handoff.create"));
        assert_eq!(ho_body.get("to").and_then(JsonValue::as_str), Some("sess-2"));
        assert_eq!(
            ho_body
                .get("ticket")
                .and_then(|t| t.get("verify_cmd"))
                .and_then(JsonValue::as_str),
            Some("cargo test")
        );
    }

    #[test]
    fn builds_release_restore_shadow_audit_preset() {
        let globals = GlobalOpts {
            port: None,
            json: false,
            agent: Some("s1".to_string()),
        };
        let parsed = parse_args(&s(&[
            "release",
            "/tmp/a.rs",
            "--kind",
            "done",
            "--ready-for-review",
        ]))
        .unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (_, _, body) = build_request(&cmd, &globals, "/tmp");
            let body = body.unwrap();
            assert_eq!(body.get("action").and_then(JsonValue::as_str), Some("claim.release"));
            assert_eq!(body.get("readyForReview").and_then(JsonValue::as_bool), Some(true));
        } else {
            panic!("expected Run");
        }

        let parsed = parse_args(&s(&["audit", "--all-projects", "--limit", "10", "--export"])).unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (_, _, body) = build_request(&cmd, &globals, "/tmp");
            let body = body.unwrap();
            assert_eq!(body.get("action").and_then(JsonValue::as_str), Some("audit.export"));
            assert_eq!(body.get("limit").and_then(JsonValue::as_i64), Some(10));
            assert!(body.get("projectRoot").is_none());
        } else {
            panic!("expected Run");
        }

        let parsed = parse_args(&s(&["preset", "parallel-dev", "--project", "/tmp"])).unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (_, _, body) = build_request(&cmd, &globals, "/tmp");
            let body = body.unwrap();
            assert_eq!(body.get("action").and_then(JsonValue::as_str), Some("settings.preset"));
            assert_eq!(body.get("preset").and_then(JsonValue::as_str), Some("parallel-dev"));
        } else {
            panic!("expected Run");
        }
    }

    #[test]
    fn parses_and_builds_prompts_commands() {
        let globals = GlobalOpts {
            port: None,
            json: false,
            agent: None,
        };

        let parsed = parse_args(&s(&["prompts", "sessions", "--active"])).unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (method, path, body) = build_request(&cmd, &globals, "/tmp");
            assert_eq!(method, "GET");
            assert_eq!(path, "/api/native-prompts?view=sessions&activeOnly=1");
            assert!(body.is_none());
        } else {
            panic!("expected Run");
        }

        let parsed = parse_args(&s(&["prompts", "show", "sess-abc"])).unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (method, path, body) = build_request(&cmd, &globals, "/tmp");
            assert_eq!(method, "GET");
            assert_eq!(path, "/api/native-prompts?sessionId=sess-abc");
            assert!(body.is_none());
        } else {
            panic!("expected Run");
        }

        let parsed = parse_args(&s(&["prompts", "search", "auth", "token"])).unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (method, path, body) = build_request(&cmd, &globals, "/tmp");
            assert_eq!(method, "GET");
            assert_eq!(path, "/api/native-prompts?view=sessions&q=auth%20token");
            assert!(body.is_none());
        } else {
            panic!("expected Run");
        }
    }

    #[test]
    fn parses_and_builds_flight_commands() {
        let globals = GlobalOpts {
            port: None,
            json: false,
            agent: None,
        };

        let parsed = parse_args(&s(&["flight", "list"])).unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (method, path, body) = build_request(&cmd, &globals, "/tmp");
            assert_eq!(method, "GET");
            assert_eq!(path, "/api/flight-recorder");
            assert!(body.is_none());
        } else {
            panic!("expected Run");
        }

        let parsed = parse_args(&s(&["flight", "show", "sess-xyz", "--limit", "25", "--offset", "10"])).unwrap();
        if let ParseOutcome::Run(_, cmd) = parsed {
            let (method, path, body) = build_request(&cmd, &globals, "/tmp");
            assert_eq!(method, "GET");
            assert_eq!(path, "/api/flight-recorder?sessionId=sess-xyz&limit=25&offset=10");
            assert!(body.is_none());
        } else {
            panic!("expected Run");
        }
    }
}
