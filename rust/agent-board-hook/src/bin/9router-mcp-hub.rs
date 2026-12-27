use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{self, Read, Stdout, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use agent_board_hook::activity::{redact_text, utc_now_iso, write_activity_entry, DETAIL_LIMIT};
use agent_board_hook::http::request_loopback_pooled;
use agent_board_hook::json::{self, JsonValue};

const VERSION: &str = "9router-mcp-hub 0.1.0";
const DEFAULT_MCP_URL: &str = "http://127.0.0.1:14444/mcp";
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const TOOLS_CACHE_TTL: Duration = Duration::from_secs(60);
const MAX_WORKERS: usize = 8;
static CACHE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

struct McpEndpoint {
    host: String,
    port: u16,
    path: String,
}

struct CachedTool {
    name: String,
    name_lower: String,
    server_raw: String,
    server_slug: String,
    description: String,
    desc_lower: String,
    raw_json: String,
    input_schema_json: Option<String>,
    accepts_reason: bool,
    read_only_hint: bool,
}

impl CachedTool {
    fn from_value(state: &HubState, val: &JsonValue) -> Self {
        let name = val
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let name_lower = name.to_ascii_lowercase();
        let server_raw = infer_server(state, &name);
        let server_slug = normalize_server_slug(&server_raw);
        let description = val
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let desc_lower = description.to_ascii_lowercase();
        let input_schema = val.get("inputSchema");
        let accepts_reason = input_schema
            .and_then(|s| s.get("properties"))
            .and_then(|p| p.get("reason"))
            .is_some();
        let read_only_hint = val
            .get("annotations")
            .and_then(|a| a.get("readOnlyHint"))
            .and_then(|v| v.as_bool())
            == Some(true);
        let input_schema_json = input_schema.map(|s| s.serialize());
        let raw_json = val.serialize();
        Self {
            name,
            name_lower,
            server_raw,
            server_slug,
            description,
            desc_lower,
            raw_json,
            input_schema_json,
            accepts_reason,
            read_only_hint,
        }
    }
}

struct ToolsCache {
    rev: Option<String>,
    fetched_at: Instant,
    tools: Arc<Vec<CachedTool>>,
}

struct Config {
    endpoint: McpEndpoint,
    token: String,
    rev_file: PathBuf,
    tools_cache_file: Option<PathBuf>,
    filtered_cache_dir: Option<PathBuf>,
    control_state_file: PathBuf,
    mcp_servers_file: PathBuf,
    guide_port: u16,
    ultra_lean_env: bool,
    workspace_preset: String,
}

struct CircuitEntry {
    strikes: u8,
    last_fail: Instant,
    probing_until: Option<Instant>,
}

struct ServerCircuitBreaker {
    strikes: Mutex<HashMap<String, CircuitEntry>>,
}

impl ServerCircuitBreaker {
    fn new() -> Self {
        Self {
            strikes: Mutex::new(HashMap::new()),
        }
    }

    fn is_open(&self, server_slug: &str, now: Instant) -> bool {
        if server_slug.is_empty() {
            return false;
        }
        let mut guard = self.strikes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get_mut(server_slug) {
            if entry.strikes < 3 {
                return false;
            }
            if now.duration_since(entry.last_fail) < Duration::from_secs(30) {
                return true;
            }
            if entry.probing_until.is_some_and(|until| now < until) {
                return true;
            }
            entry.probing_until = Some(now + Duration::from_secs(30));
            return false;
        }
        false
    }

    fn record_failure(&self, server_slug: &str, now: Instant) {
        if server_slug.is_empty() {
            return;
        }
        let mut guard = self.strikes.lock().unwrap_or_else(|e| e.into_inner());
        let next = match guard.get(server_slug) {
            Some(entry) if now.duration_since(entry.last_fail) < Duration::from_secs(30) => {
                entry.strikes.saturating_add(1)
            }
            Some(entry) if entry.strikes >= 3 => entry.strikes,
            _ => 1,
        };
        guard.insert(
            server_slug.to_string(),
            CircuitEntry {
                strikes: next,
                last_fail: now,
                probing_until: None,
            },
        );
    }

    fn record_success(&self, server_slug: &str) {
        if server_slug.is_empty() {
            return;
        }
        let mut guard = self.strikes.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(server_slug);
    }
}

struct HubState {
    config: Config,
    upstream_seq: AtomicU64,
    client_initialized: AtomicBool,
    upstream_initialized: AtomicBool,
    upstream_init_lock: Mutex<()>,
    last_init_params: Mutex<Option<JsonValue>>,
    init_state: (Mutex<u8>, Condvar),
    client_name: Mutex<String>,
    session_id: Mutex<Option<String>>,
    known_servers: Mutex<Option<Vec<String>>>,
    tools_cache: Mutex<Option<ToolsCache>>,
    circuit_breaker: ServerCircuitBreaker,
    framing: AtomicU8,
    stdout: Mutex<Stdout>,
    workers: (Mutex<usize>, Condvar),
    shutdown: AtomicBool,
}

struct InitGuard<'a> {
    state: &'a HubState,
}

impl Drop for InitGuard<'_> {
    fn drop(&mut self) {
        let (lock, cvar) = &self.state.init_state;
        let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
        *s = 2;
        cvar.notify_all();
    }
}

struct WorkerGuard {
    state: Arc<HubState>,
}

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &self.state.workers;
        let mut count = lock.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        cvar.notify_all();
    }
}

fn load_env_file(path: &Path) {
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some(eq) = trimmed.find('=') else {
            continue;
        };
        if eq == 0 {
            continue;
        }
        let k = trimmed[..eq].trim();
        let mut v = trimmed[eq + 1..].trim();
        if v.len() >= 2
            && ((v.starts_with('"') && v.ends_with('"'))
                || (v.starts_with('\'') && v.ends_with('\'')))
        {
            v = &v[1..v.len() - 1];
        }
        if !k.is_empty() && env::var_os(k).is_none() {
            env::set_var(k, v);
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

fn parse_mcp_url(raw: &str) -> Result<McpEndpoint, String> {
    let trimmed = raw.trim();
    if trimmed.starts_with("https://") {
        return Err(
            "HTTPS is not supported for CONTEXTFORGE_MCP_URL in 9router-mcp-hub; use http:// loopback"
                .to_string(),
        );
    }
    let Some(rest) = trimmed.strip_prefix("http://") else {
        return Err("Invalid CONTEXTFORGE_MCP_URL: must use http://".to_string());
    };
    let (authority, path) = match rest.find(['/', '?', '#']) {
        Some(idx) => {
            let p = &rest[idx..];
            let p_clean = if p.starts_with('/') {
                p.to_string()
            } else {
                format!("/{}", p)
            };
            (&rest[..idx], p_clean)
        }
        None => (rest, "/".to_string()),
    };
    if authority.is_empty() {
        return Err("Invalid CONTEXTFORGE_MCP_URL: missing host".to_string());
    }
    let (host, port) = if authority.starts_with('[') {
        let Some(end_bracket) = authority.find(']') else {
            return Err("Invalid CONTEXTFORGE_MCP_URL: malformed IPv6 host".to_string());
        };
        let h = &authority[..=end_bracket];
        let after = &authority[end_bracket + 1..];
        let p = if after.is_empty() {
            80
        } else if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .ok()
                .filter(|&n| n > 0)
                .ok_or_else(|| "Invalid CONTEXTFORGE_MCP_URL: invalid port".to_string())?
        } else {
            return Err("Invalid CONTEXTFORGE_MCP_URL: malformed authority".to_string());
        };
        (h.to_string(), p)
    } else if let Some((h, port_str)) = authority.rsplit_once(':') {
        let p = port_str
            .parse::<u16>()
            .ok()
            .filter(|&n| n > 0)
            .ok_or_else(|| "Invalid CONTEXTFORGE_MCP_URL: invalid port".to_string())?;
        (h.to_string(), p)
    } else {
        (authority.to_string(), 80)
    };

    if !is_loopback_host(&host) {
        return Err("CONTEXTFORGE_MCP_URL must use a loopback origin".to_string());
    }
    Ok(McpEndpoint { host, port, path })
}

fn is_workspace_auto_preset_enabled(tuning_file: &Path, settings_file: &Path) -> bool {
    if env::var("NINEROUTER_WORKSPACE_AUTO_PRESET").ok().as_deref() == Some("0") {
        return false;
    }
    if let Some(val) = read_control_state_safe(tuning_file)
        .and_then(|v| v.get("workspaceAutoPreset").and_then(|b| b.as_bool()))
    {
        return val;
    }
    if let Some(val) = read_control_state_safe(settings_file)
        .and_then(|v| v.get("workspaceAutoPreset").and_then(|b| b.as_bool()))
    {
        return val;
    }
    true
}

fn detect_workspace_preset(dir: &Path) -> &'static str {
    let Ok(entries) = fs::read_dir(dir) else {
        return "default";
    };
    let mut has_hardware = false;
    let mut has_3d = false;
    let mut has_code = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if s.ends_with(".kicad_pro")
            || s.ends_with(".kicad_sch")
            || s.ends_with(".sv")
            || s.ends_with(".v")
        {
            has_hardware = true;
            break;
        }
        if s.ends_with(".blend") || s.ends_with(".rbxl") || s.ends_with(".rbxlx") {
            has_3d = true;
        } else if matches!(
            s.as_ref(),
            "Cargo.toml" | "package.json" | "pyproject.toml" | "go.mod"
        ) {
            has_code = true;
        }
    }
    if has_hardware {
        "hardware"
    } else if has_3d {
        "3d"
    } else if has_code {
        "code"
    } else {
        "default"
    }
}

fn workspace_preset_boost_servers(preset: &str) -> &'static [&'static str] {
    match preset {
        "hardware" => &["kicad"],
        "3d" => &["blender", "roblox-studio"],
        "code" => &["git", "context7", "agy-fast", "agent-board"],
        _ => &[],
    }
}

fn fnv1a_64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in input.as_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", hash)
}

fn compact_filtered_cache_path(
    state: &HubState,
    mode_key: &str,
    workspace_tag: &str,
) -> Option<PathBuf> {
    let dir = state.config.filtered_cache_dir.as_ref()?;
    let h = fnv1a_64_hex(&format!("{}|{}", mode_key, workspace_tag));
    Some(dir.join(format!("mcp-hub-active-{}.json", h)))
}

fn home_dir() -> PathBuf {
    PathBuf::from(env::var("HOME").unwrap_or_else(|_| "/tmp".to_string()))
}

fn build_config() -> Result<Config, String> {
    let home = home_dir();
    let default_env_file = home
        .join(".local")
        .join("share")
        .join("router-companions")
        .join("contextforge")
        .join("ide-mcp-client.env");
    let env_file = env::var("MCP_HUB_ENV_FILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or(default_env_file);
    load_env_file(&env_file);

    let mcp_url = env::var("CONTEXTFORGE_MCP_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_MCP_URL.to_string());
    let endpoint = parse_mcp_url(&mcp_url)?;
    let token = env::var("CONTEXTFORGE_IDE_TOKEN").unwrap_or_default();

    let rev_file = env::var("MCP_TOOLS_REV_FILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".9router").join("mcp-tools.rev"));
    let control_state_file = env::var("NATIVE_CONTROL_STATE_PATH")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".9router").join("control-state.json"));
    let mcp_servers_file = home.join(".9router").join("mcp-servers.json");

    let guide_port = env::var("NINEROUTER_PORT")
        .ok()
        .or_else(|| env::var("PORT").ok())
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(20128);

    let ultra_lean_env = env::var("MCP_ULTRA_LEAN").ok().as_deref() == Some("1");
    let disk_cache_disabled = env::var("MCP_TOOLS_DISK_CACHE").ok().as_deref() == Some("0");
    let tools_cache_file = if disk_cache_disabled {
        None
    } else {
        Some(
            env::var("MCP_TOOLS_CACHE_FILE")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".9router").join("cache").join("mcp-hub-tools.json")),
        )
    };
    let filtered_cache_dir = tools_cache_file
        .as_ref()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    let tuning_file = env::var("NINEROUTER_TUNING_FILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".9router").join("runtime-tuning.json"));
    let settings_file = home.join(".9router").join("settings.json");
    let workspace_preset = if is_workspace_auto_preset_enabled(&tuning_file, &settings_file) {
        env::current_dir()
            .map(|d| detect_workspace_preset(&d).to_string())
            .unwrap_or_else(|_| "default".to_string())
    } else {
        "default".to_string()
    };

    Ok(Config {
        endpoint,
        token,
        rev_file,
        tools_cache_file,
        filtered_cache_dir,
        control_state_file,
        mcp_servers_file,
        guide_port,
        ultra_lean_env,
        workspace_preset,
    })
}

fn normalize_server_slug(name: &str) -> String {
    name.trim().to_ascii_lowercase().replace('_', "-")
}

fn get_known_servers(state: &HubState) -> Vec<String> {
    let mut guard = state.known_servers.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref cached) = *guard {
        return cached.clone();
    }
    let mut names = Vec::new();
    if let Ok(raw) = fs::read_to_string(&state.config.mcp_servers_file) {
        if let Ok(parsed) = json::parse(&raw) {
            if let Some(servers) = parsed.get("servers") {
                match servers {
                    JsonValue::Array(arr) => {
                        for item in arr {
                            let n = item
                                .get("name")
                                .and_then(|v| v.as_str())
                                .or_else(|| item.get("id").and_then(|v| v.as_str()));
                            if let Some(s) = n {
                                if !s.is_empty() {
                                    names.push(s.to_string());
                                }
                            }
                        }
                    }
                    JsonValue::Object(entries) => {
                        for (k, _) in entries {
                            if !k.is_empty() {
                                names.push(k.clone());
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    names.sort_by(|a, b| b.len().cmp(&a.len()));
    *guard = Some(names.clone());
    names
}

fn infer_server(state: &HubState, tool_name: &str) -> String {
    if tool_name.is_empty() {
        return String::new();
    }
    let lower = tool_name.to_ascii_lowercase();
    for srv in get_known_servers(state) {
        let sl = srv.to_ascii_lowercase();
        let dash = sl.replace('_', "-");
        if lower == sl
            || lower.starts_with(&format!("{}-", sl))
            || lower == dash
            || lower.starts_with(&format!("{}-", dash))
        {
            return dash;
        }
    }
    match lower.find('-') {
        Some(idx) if idx > 0 => lower[..idx].to_string(),
        _ => String::new(),
    }
}

fn mcp_discover_meta_tool() -> JsonValue {
    JsonValue::obj(vec![
        ("name", JsonValue::str_val("mcp_discover")),
        (
            "description",
            JsonValue::str_val("Search or list active filtered MCP tools with compact summaries"),
        ),
        (
            "inputSchema",
            JsonValue::obj(vec![
                ("type", JsonValue::str_val("object")),
                (
                    "properties",
                    JsonValue::obj(vec![
                        ("query", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("limit", JsonValue::obj(vec![("type", JsonValue::str_val("integer"))])),
                    ]),
                ),
                (
                    "required",
                    JsonValue::Array(vec![JsonValue::str_val("query")]),
                ),
                ("additionalProperties", JsonValue::Bool(false)),
            ]),
        ),
    ])
}

fn mcp_execute_meta_tool() -> JsonValue {
    JsonValue::obj(vec![
        ("name", JsonValue::str_val("mcp_execute")),
        (
            "description",
            JsonValue::str_val("Execute a tool from the active filtered MCP catalog"),
        ),
        (
            "inputSchema",
            JsonValue::obj(vec![
                ("type", JsonValue::str_val("object")),
                (
                    "properties",
                    JsonValue::obj(vec![
                        ("server", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("tool", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("arguments", JsonValue::obj(vec![("type", JsonValue::str_val("object"))])),
                    ]),
                ),
                (
                    "required",
                    JsonValue::Array(vec![
                        JsonValue::str_val("server"),
                        JsonValue::str_val("tool"),
                    ]),
                ),
                ("additionalProperties", JsonValue::Bool(false)),
            ]),
        ),
    ])
}

fn guide_meta_tool() -> JsonValue {
    JsonValue::obj(vec![
        ("name", JsonValue::str_val("9router_guide")),
        (
            "description",
            JsonValue::str_val(
                "Discover and invoke any 9Router knowledge asset (skills, agents, rules, memory, prompts, plugins) or any live ContextForge / Antigravity MCP tool on demand without bloating tool context.",
            ),
        ),
        (
            "inputSchema",
            JsonValue::obj(vec![
                ("type", JsonValue::str_val("object")),
                (
                    "properties",
                    JsonValue::obj(vec![
                        (
                            "action",
                            JsonValue::obj(vec![
                                ("type", JsonValue::str_val("string")),
                                (
                                    "enum",
                                    JsonValue::Array(vec![
                                        JsonValue::str_val("search_mcp"),
                                        JsonValue::str_val("call_mcp"),
                                        JsonValue::str_val("search_knowledge"),
                                        JsonValue::str_val("read_asset"),
                                        JsonValue::str_val("status"),
                                    ]),
                                ),
                            ]),
                        ),
                        ("query", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("tab", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("type", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("id", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("toolName", JsonValue::obj(vec![("type", JsonValue::str_val("string"))])),
                        ("arguments", JsonValue::obj(vec![("type", JsonValue::str_val("object"))])),
                    ]),
                ),
                (
                    "required",
                    JsonValue::Array(vec![JsonValue::str_val("action")]),
                ),
            ]),
        ),
    ])
}

fn read_control_state_safe(path: &Path) -> Option<JsonValue> {
    let raw = fs::read_to_string(path).ok()?;
    match json::parse(&raw) {
        Ok(val @ JsonValue::Object(_)) => Some(val),
        _ => None,
    }
}

fn read_active_mcp_servers(parsed: Option<&JsonValue>) -> Option<HashSet<String>> {
    let arr = parsed?.get("activeMcpServers")?.as_array()?;
    let mut set = HashSet::new();
    for item in arr {
        if let Some(s) = item.as_str() {
            let slug = normalize_server_slug(s);
            if !slug.is_empty() {
                set.insert(slug);
            }
        }
    }
    Some(set)
}

fn is_ultra_lean_from_state(state: &HubState, parsed: Option<&JsonValue>) -> bool {
    parsed
        .and_then(|p| p.get("ultraLeanMcp"))
        .and_then(|v| v.as_bool())
        == Some(true)
        || state.config.ultra_lean_env
}

fn is_code_mode_active(state: &HubState) -> bool {
    if env::var("MCP_HUB_CODE_MODE")
        .map(|v| v.trim() == "1" || v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        return true;
    }
    let parsed = read_control_state_safe(&state.config.control_state_file);
    if !is_ultra_lean_from_state(state, parsed.as_ref()) {
        return false;
    }
    if parsed
        .as_ref()
        .and_then(|p| p.get("strategy"))
        .and_then(|v| v.as_str())
        == Some("code-mode")
    {
        return true;
    }
    let harness = env::var("MCP_HUB_HARNESS")
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    if let (Some(h), Some(arr)) = (
        harness,
        parsed
            .as_ref()
            .and_then(|p| p.get("codeModeHarnesses"))
            .and_then(|v| v.as_array()),
    ) {
        return arr
            .iter()
            .filter_map(|v| v.as_str())
            .any(|item| item.trim().to_ascii_lowercase() == h);
    }
    false
}

fn compute_mode_key(state: &HubState) -> String {
    let parsed = read_control_state_safe(&state.config.control_state_file);
    let ro = is_read_only_mode(parsed.as_ref());
    let mode_tag = parsed
        .as_ref()
        .and_then(|p| p.get("activeMode").or_else(|| p.get("mode")))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "default".to_string());
    let servers_part = match read_active_mcp_servers(parsed.as_ref()) {
        Some(allowed) => {
            let mut slugs: Vec<String> = allowed.into_iter().collect();
            slugs.sort();
            format!("active:{}", slugs.join(","))
        }
        None => "all".to_string(),
    };
    let lean_part = if is_ultra_lean_from_state(state, parsed.as_ref()) {
        "ultra-lean"
    } else {
        "full"
    };
    format!("{}|ro={}|mode={}|{}", lean_part, ro, mode_tag, servers_part)
}

fn is_read_only_mode(parsed: Option<&JsonValue>) -> bool {
    let Some(mode) = parsed
        .and_then(|p| p.get("activeMode").or_else(|| p.get("mode")))
        .and_then(|v| v.as_str())
    else {
        return false;
    };
    matches!(
        mode.trim().to_ascii_lowercase().as_str(),
        "eco" | "research" | "ask" | "plan"
    )
}

fn filter_tools_by_active_mode<'a>(state: &HubState, tools: &'a [CachedTool]) -> Vec<&'a CachedTool> {
    let parsed = read_control_state_safe(&state.config.control_state_file);
    let is_ultra_lean = is_ultra_lean_from_state(state, parsed.as_ref());
    let read_only_filtered = is_read_only_mode(parsed.as_ref());

    let boost = workspace_preset_boost_servers(&state.config.workspace_preset);
    let mut filtered: Vec<&'a CachedTool> = if let Some(mut allowed) = read_active_mcp_servers(parsed.as_ref()) {
        if !is_ultra_lean {
            for srv in boost {
                allowed.insert((*srv).to_string());
            }
        }
        tools
            .iter()
            .filter(|t| allowed.contains(&t.server_slug))
            .collect()
    } else if is_ultra_lean {
        tools
            .iter()
            .filter(|t| {
                matches!(
                    t.server_slug.as_str(),
                    "time" | "memory" | "sequential-thinking"
                )
            })
            .take(24)
            .collect()
    } else if !boost.is_empty() {
        let mut boosted = Vec::new();
        let mut rest = Vec::new();
        for t in tools {
            if boost.contains(&t.server_slug.as_str()) {
                boosted.push(t);
            } else {
                rest.push(t);
            }
        }
        boosted.extend(rest);
        boosted
    } else {
        tools.iter().collect()
    };

    filtered.retain(|t| {
        t.name != "9router_guide"
            && t.name != "mcp_discover"
            && t.name != "mcp_execute"
            && (!read_only_filtered || t.read_only_hint)
    });
    filtered
}

fn is_sensitive_key(k: &str) -> bool {
    matches!(
        k.to_ascii_lowercase().as_str(),
        "token" | "secret" | "password" | "passwd" | "api_key" | "apikey" | "auth" | "cookie"
    )
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let keep = max_chars.saturating_sub(3);
    let cut = s
        .char_indices()
        .nth(keep)
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    format!("{}...", &s[..cut])
}

fn format_args_detail(args: Option<&JsonValue>) -> String {
    let Some(JsonValue::Object(entries)) = args else {
        return String::new();
    };
    let mut parts = Vec::with_capacity(entries.len());
    for (k, v) in entries {
        if is_sensitive_key(k) {
            parts.push(format!("{}=[REDACTED]", k));
        } else {
            let sv = match v {
                JsonValue::String(s) => s.clone(),
                other => other.serialize(),
            };
            parts.push(format!("{}={}", k, truncate_chars(&sv, 90)));
        }
    }
    redact_text(&parts.join(", "), DETAIL_LIMIT)
}

fn parse_sse_or_json(raw: &str, content_type: &str) -> Result<JsonValue, String> {
    if content_type.to_ascii_lowercase().contains("text/event-stream") {
        let normalized = raw.replace("\r\n", "\n");
        for block in normalized.rsplit("\n\n") {
            let mut data_lines = Vec::new();
            for line in block.split('\n') {
                if let Some(rest) = line.strip_prefix("data:") {
                    data_lines.push(rest.trim_start());
                }
            }
            if data_lines.is_empty() {
                continue;
            }
            let joined = data_lines.join("\n");
            let trimmed = joined.trim();
            if trimmed.is_empty() || trimmed == "[DONE]" {
                continue;
            }
            if let Ok(val) = json::parse(trimmed) {
                return Ok(val);
            }
        }
        return Err("No valid SSE JSON event".to_string());
    }
    json::parse(raw).map_err(|_| "Invalid upstream JSON response".to_string())
}

fn next_seq(state: &HubState) -> JsonValue {
    let id = state.upstream_seq.fetch_add(1, Ordering::Relaxed);
    JsonValue::int(id as i64)
}

fn post_mcp_raw(state: &HubState, payload: &JsonValue, timeout_ms: u64) -> Result<JsonValue, String> {
    let body = payload.serialize();
    let mut headers: Vec<(&str, &str)> = vec![
        ("Content-Type", "application/json"),
        ("Accept", "application/json, text/event-stream"),
    ];
    let auth_header = if !state.config.token.is_empty() {
        Some(format!("Bearer {}", state.config.token))
    } else {
        None
    };
    if let Some(ref auth) = auth_header {
        headers.push(("Authorization", auth));
    }
    let sid = {
        let guard = state.session_id.lock().unwrap_or_else(|e| e.into_inner());
        guard.clone()
    };
    if let Some(ref s) = sid {
        headers.push(("Mcp-Session-Id", s));
    }

    let resp = request_loopback_pooled(
        "POST",
        &state.config.endpoint.host,
        state.config.endpoint.port,
        &state.config.endpoint.path,
        &headers,
        Some(&body),
        timeout_ms,
        MAX_FRAME_BYTES,
    )?;

    if let Some(new_sid) = resp.header("mcp-session-id") {
        if !new_sid.is_empty() {
            let mut guard = state.session_id.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(new_sid.to_string());
        }
    }

    if !(200..300).contains(&resp.status) {
        return Err(format!("Upstream HTTP {}", resp.status));
    }

    let ct = resp.header("content-type").unwrap_or("");
    parse_sse_or_json(&resp.body, ct)
}

fn ensure_upstream_session(state: &HubState) {
    if state.upstream_initialized.load(Ordering::Acquire) {
        return;
    }
    let _guard = state
        .upstream_init_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if state.upstream_initialized.load(Ordering::Acquire) {
        return;
    }
    let params = state
        .last_init_params
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| {
            JsonValue::obj(vec![
                ("protocolVersion", JsonValue::str_val("2024-11-05")),
                ("capabilities", JsonValue::Object(Vec::new())),
                (
                    "clientInfo",
                    JsonValue::obj(vec![
                        ("name", JsonValue::str_val("9router-mcp-hub")),
                        ("version", JsonValue::str_val("1.0.0")),
                    ]),
                ),
            ])
        });
    let init_req = JsonValue::obj(vec![
        ("jsonrpc", JsonValue::str_val("2.0")),
        ("id", next_seq(state)),
        ("method", JsonValue::str_val("initialize")),
        ("params", params),
    ]);
    if post_mcp_raw(state, &init_req, 10_000).is_ok() {
        let notif = JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("method", JsonValue::str_val("notifications/initialized")),
        ]);
        let _ = post_mcp_raw(state, &notif, 5_000);
        state.upstream_initialized.store(true, Ordering::Release);
    }
}

fn post_mcp(state: &HubState, payload: &JsonValue, timeout_ms: u64) -> Result<JsonValue, String> {
    ensure_upstream_session(state);
    post_mcp_raw(state, payload, timeout_ms)
}

enum GuideAuthToken {
    Cli(String),
    Bearer(String),
}

fn read_guide_auth_token() -> Option<GuideAuthToken> {
    if let Ok(tok) = env::var("NINEROUTER_CLI_TOKEN") {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(GuideAuthToken::Cli(t.to_string()));
        }
    }
    if let Ok(data_dir) = env::var("DATA_DIR") {
        let d = data_dir.trim();
        if !d.is_empty() {
            let path = PathBuf::from(d).join(".cli-token");
            if let Ok(raw) = fs::read_to_string(path) {
                let t = raw.trim();
                if !t.is_empty() {
                    return Some(GuideAuthToken::Cli(t.to_string()));
                }
            }
        }
    }
    let home_token = home_dir().join(".9router").join(".cli-token");
    if let Ok(raw) = fs::read_to_string(home_token) {
        let t = raw.trim();
        if !t.is_empty() {
            return Some(GuideAuthToken::Cli(t.to_string()));
        }
    }
    if let Ok(key) = env::var("NINEROUTER_API_KEY") {
        let k = key.trim();
        if !k.is_empty() {
            return Some(GuideAuthToken::Bearer(k.to_string()));
        }
    }
    None
}

fn post_native_guide(state: &HubState, payload: &JsonValue) -> Result<JsonValue, String> {
    let body = payload.serialize();
    let origin = format!("http://127.0.0.1:{}", state.config.guide_port);
    let mut headers: Vec<(&str, &str)> = vec![
        ("Content-Type", "application/json"),
        ("Origin", origin.as_str()),
    ];
    let auth_header = read_guide_auth_token().map(|tok| match tok {
        GuideAuthToken::Cli(t) => ("x-9r-cli-token", t),
        GuideAuthToken::Bearer(k) => ("Authorization", format!("Bearer {}", k)),
    });
    if let Some((ref name, ref val)) = auth_header {
        headers.push((*name, val.as_str()));
    }
    let resp = request_loopback_pooled(
        "POST",
        "127.0.0.1",
        state.config.guide_port,
        "/api/native-guide",
        &headers,
        Some(&body),
        4_000,
        MAX_FRAME_BYTES,
    )?;
    let parsed = json::parse(&resp.body).map_err(|_| format!("HTTP {}", resp.status))?;
    if (200..300).contains(&resp.status) {
        Ok(parsed)
    } else {
        let msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("HTTP {}", resp.status));
        Err(msg)
    }
}

#[derive(Clone, PartialEq, Eq)]
struct RevState {
    tools_rev: Option<String>,
    mode_rev: Option<String>,
    raw: String,
    mode_only: bool,
}

fn rev_field_str(obj: &JsonValue, keys: &[&str]) -> Option<String> {
    for &k in keys {
        if let Some(v) = obj.get(k) {
            if matches!(v, JsonValue::Null) {
                continue;
            }
            let s = v.to_string_value();
            let t = s.trim();
            if !t.is_empty() && t != "0" {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn parse_rev_text(raw: &str) -> RevState {
    let trimmed = raw.trim();
    if let Ok(obj @ JsonValue::Object(_)) = json::parse(trimmed) {
        let mode_rev = rev_field_str(&obj, &["modeRev"]);
        let is_mode_event = obj.get("event").and_then(|v| v.as_str()) == Some("mode/changed");
        let tools_rev = rev_field_str(&obj, &["toolsRev"]).or_else(|| {
            if mode_rev.is_none() && !is_mode_event {
                rev_field_str(&obj, &["rev"])
            } else {
                None
            }
        });
        let mode_only = tools_rev.is_none() && mode_rev.is_some();
        return RevState {
            tools_rev,
            mode_rev,
            raw: trimmed.to_string(),
            mode_only,
        };
    }

    let mut tools_parts = Vec::new();
    let mut mode_rev = None;
    for line in trimmed.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if t.starts_with("mode:") {
            mode_rev = Some(t.to_string());
        } else {
            tools_parts.push(t.to_string());
        }
    }
    let tools_rev = if tools_parts.is_empty() {
        None
    } else {
        Some(tools_parts.join("\n"))
    };
    let mode_only = tools_rev.is_none() && mode_rev.is_some();
    RevState {
        tools_rev,
        mode_rev,
        raw: trimmed.to_string(),
        mode_only,
    }
}

fn read_rev_state(path: &Path) -> Option<RevState> {
    fs::read_to_string(path).ok().map(|s| parse_rev_text(&s))
}

fn read_rev_safe(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().map(|s| s.trim().to_string())
}

#[cfg(test)]
fn is_mode_only_rev(rev: Option<&str>) -> bool {
    let Some(r) = rev else {
        return false;
    };
    parse_rev_text(r).mode_only
}

fn atomic_write_private(path: &Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let seq = CACHE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), seq));
    if fs::write(&tmp, bytes).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        if fs::rename(&tmp, path).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }
}

fn read_disk_tools_cache(
    state: &HubState,
    current_rev: Option<&str>,
    mode_only_rev: bool,
) -> Option<Arc<Vec<CachedTool>>> {
    let cache_path = state.config.tools_cache_file.as_ref()?;
    let meta = fs::metadata(cache_path).ok()?;
    let modified = meta.modified().ok()?;
    if modified.elapsed().ok()? > Duration::from_secs(300) {
        return None;
    }
    let raw = fs::read_to_string(cache_path).ok()?;
    let parsed = json::parse(&raw).ok()?;
    let cached_rev = parsed.get("rev").and_then(|v| v.as_str());
    if !mode_only_rev && cached_rev != current_rev {
        return None;
    }
    let arr = parsed.get("tools").and_then(|v| v.as_array())?;
    if arr.is_empty() {
        return None;
    }
    let mut tools = Vec::with_capacity(arr.len());
    for t in arr {
        tools.push(CachedTool::from_value(state, t));
    }
    tools.shrink_to_fit();
    Some(Arc::new(tools))
}

fn write_disk_tools_cache(cache_path: &Path, rev: Option<&str>, tools: &[JsonValue]) {
    if tools.is_empty() {
        return;
    }
    let payload = JsonValue::obj(vec![
        (
            "rev",
            rev.map(JsonValue::str_val).unwrap_or(JsonValue::Null),
        ),
        ("tools", JsonValue::Array(tools.to_vec())),
    ])
    .serialize();
    atomic_write_private(cache_path, payload.as_bytes());
}

fn read_filtered_disk_cache(
    state: &HubState,
    current_rev: Option<&str>,
    mode_only_rev: bool,
    mode_key: &str,
) -> Option<Vec<String>> {
    let cache_path =
        compact_filtered_cache_path(state, mode_key, &state.config.workspace_preset)?;
    let full_mode_key = format!("{}@{}", mode_key, state.config.workspace_preset);
    let meta = fs::metadata(&cache_path).ok()?;
    let modified = meta.modified().ok()?;
    if modified.elapsed().ok()? > Duration::from_secs(300) {
        return None;
    }
    let raw = fs::read_to_string(&cache_path).ok()?;
    let parsed = json::parse(&raw).ok()?;
    if let Some(cached_at) = parsed.get("cached_at").and_then(|v| v.as_i64()) {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        if now_secs.saturating_sub(cached_at) > 300 {
            return None;
        }
    }
    let cached_mode = parsed.get("mode_key").and_then(|v| v.as_str())?;
    if cached_mode != full_mode_key {
        return None;
    }
    let cached_rev = parsed.get("rev").and_then(|v| v.as_str());
    if !mode_only_rev && cached_rev != current_rev {
        return None;
    }
    let arr = parsed.get("tools").and_then(|v| v.as_array())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        if item.get("name").and_then(|v| v.as_str()) != Some("9router_guide") {
            out.push(item.serialize());
        }
    }
    Some(out)
}

fn write_filtered_disk_cache(
    cache_path: &Path,
    rev: Option<&str>,
    mode_key: &str,
    tools: &[&CachedTool],
) {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let rev_json = rev
        .map(|r| JsonValue::str_val(r).serialize())
        .unwrap_or_else(|| "null".to_string());
    let mode_json = JsonValue::str_val(mode_key).serialize();
    let total_bytes: usize = 96
        + rev_json.len()
        + mode_json.len()
        + tools.iter().map(|t| t.raw_json.len() + 1).sum::<usize>();
    let mut payload = String::with_capacity(total_bytes);
    payload.push_str("{\"rev\":");
    payload.push_str(&rev_json);
    payload.push_str(",\"mode_key\":");
    payload.push_str(&mode_json);
    payload.push_str(",\"cached_at\":");
    payload.push_str(&now_secs.to_string());
    payload.push_str(",\"tools\":[");
    for (idx, t) in tools.iter().enumerate() {
        if idx > 0 {
            payload.push(',');
        }
        payload.push_str(&t.raw_json);
    }
    payload.push_str("]}");
    atomic_write_private(cache_path, payload.as_bytes());
}

fn fetch_all_tools(
    state: &HubState,
    list_params: Option<&JsonValue>,
) -> Result<Arc<Vec<CachedTool>>, JsonValue> {
    let rev_state = read_rev_state(&state.config.rev_file);
    let rev = rev_state.as_ref().and_then(|r| r.tools_rev.clone());
    let mode_only_rev = rev_state.as_ref().is_some_and(|r| r.mode_only);
    {
        let guard = state.tools_cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref cache) = *guard {
            if (cache.rev == rev || mode_only_rev)
                && cache.fetched_at.elapsed() < TOOLS_CACHE_TTL
            {
                return Ok(Arc::clone(&cache.tools));
            }
        }
    }

    let is_plain_list =
        list_params.is_none_or(|p| matches!(p, JsonValue::Object(entries) if entries.is_empty()));
    if is_plain_list {
        if let Some(disk_tools) = read_disk_tools_cache(state, rev.as_deref(), mode_only_rev) {
            let mode_key = compute_mode_key(state);
            if let Some(ref fpath) =
                compact_filtered_cache_path(state, &mode_key, &state.config.workspace_preset)
            {
                let full_mode_key = format!("{}@{}", mode_key, state.config.workspace_preset);
                let filtered = filter_tools_by_active_mode(state, &disk_tools);
                write_filtered_disk_cache(fpath, rev.as_deref(), &full_mode_key, &filtered);
            }
            let mut guard = state.tools_cache.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(ToolsCache {
                rev,
                fetched_at: Instant::now(),
                tools: Arc::clone(&disk_tools),
            });
            return Ok(disk_tools);
        }
    }

    let mut all_tools = Vec::new();
    let mut raw_tools_for_disk = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..50 {
        let mut req = JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("id", next_seq(state)),
            ("method", JsonValue::str_val("tools/list")),
        ]);
        if let Some(ref cur) = cursor {
            let mut p = match list_params {
                Some(JsonValue::Object(entries)) => JsonValue::Object(entries.clone()),
                _ => JsonValue::Object(Vec::new()),
            };
            p.set("cursor", JsonValue::str_val(cur.clone()));
            req.set("params", p);
        } else if let Some(lp) = list_params {
            req.set("params", lp.clone());
        }

        let resp = post_mcp(state, &req, 30_000)
            .map_err(|e| JsonValue::obj(vec![("code", JsonValue::int(-32000)), ("message", JsonValue::str_val(e))]))?;
        if let Some(err) = resp.get("error") {
            return Err(err.clone());
        }
        if let Some(arr) = resp
            .get("result")
            .and_then(|r| r.get("tools"))
            .and_then(|t| t.as_array())
        {
            all_tools.reserve(arr.len());
            if is_plain_list && state.config.tools_cache_file.is_some() {
                raw_tools_for_disk.reserve(arr.len());
            }
            for t in arr {
                if is_plain_list && state.config.tools_cache_file.is_some() {
                    raw_tools_for_disk.push(t.clone());
                }
                all_tools.push(CachedTool::from_value(state, t));
            }
        }
        cursor = resp
            .get("result")
            .and_then(|r| r.get("nextCursor"))
            .and_then(|c| c.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        if cursor.is_none() {
            break;
        }
    }

    all_tools.shrink_to_fit();
    if is_plain_list {
        if let Some(ref cache_path) = state.config.tools_cache_file {
            write_disk_tools_cache(cache_path, rev.as_deref(), &raw_tools_for_disk);
        }
        let mode_key = compute_mode_key(state);
        if let Some(ref fpath) =
            compact_filtered_cache_path(state, &mode_key, &state.config.workspace_preset)
        {
            let full_mode_key = format!("{}@{}", mode_key, state.config.workspace_preset);
            let filtered = filter_tools_by_active_mode(state, &all_tools);
            write_filtered_disk_cache(fpath, rev.as_deref(), &full_mode_key, &filtered);
        }
    }

    let shared = Arc::new(all_tools);
    let mut guard = state.tools_cache.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(ToolsCache {
        rev,
        fetched_at: Instant::now(),
        tools: Arc::clone(&shared),
    });
    Ok(shared)
}

const ACTIVE_PLUGIN_MCP_MAX_AGE_SECS: u64 = 14 * 24 * 60 * 60;
const KNOWN_ACTIVE_PLUGIN_MCP_PREFIXES: &[&str] = &[
    "cad_cad",
    "scientific-literature_",
    "structural-biology_",
    "agy-fast_fast",
];

struct PluginToolEntry {
    name: String,
    name_lower: String,
    server: String,
    server_slug: String,
    description: String,
    desc_lower: String,
    input_schema: JsonValue,
}

fn ag_mcp_root_for(state: &HubState) -> PathBuf {
    let derived = state
        .config
        .mcp_servers_file
        .parent()
        .and_then(|p| p.parent())
        .map(|h| h.join(".gemini").join("antigravity").join("mcp"));
    if let Some(p) = derived {
        if p.exists() {
            return p;
        }
    }
    home_dir().join(".gemini").join("antigravity").join("mcp")
}

fn is_active_plugin_mcp_dir(dir_name: &str, path: &Path, cf_slugs: &HashSet<String>) -> bool {
    if dir_name.is_empty() || dir_name.starts_with('.') || dir_name == "9router-mcp" {
        return false;
    }
    if cf_slugs.contains(&normalize_server_slug(dir_name)) {
        return false;
    }
    if KNOWN_ACTIVE_PLUGIN_MCP_PREFIXES
        .iter()
        .any(|p| dir_name == *p || dir_name.starts_with(p))
    {
        return true;
    }
    if let Ok(meta) = fs::metadata(path) {
        if let Ok(modified) = meta.modified() {
            if let Ok(age) = SystemTime::now().duration_since(modified) {
                return age.as_secs() <= ACTIVE_PLUGIN_MCP_MAX_AGE_SECS;
            }
        }
    }
    false
}

fn scan_antigravity_plugin_tools(state: &HubState, cf_slugs: &HashSet<String>) -> Vec<PluginToolEntry> {
    let root = ag_mcp_root_for(state);
    let Ok(dirs) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in dirs.flatten() {
        let dir_path = entry.path();
        if !dir_path.is_dir() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        if !is_active_plugin_mcp_dir(&dir_name, &dir_path, cf_slugs) {
            continue;
        }
        let Ok(files) = fs::read_dir(&dir_path) else {
            continue;
        };
        let server_slug = normalize_server_slug(&dir_name);
        for file in files.flatten() {
            let fpath = file.path();
            if !fpath.is_file() {
                continue;
            }
            let fname = file.file_name().to_string_lossy().to_string();
            if !fname.ends_with(".json") {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&fpath) else {
                continue;
            };
            let Ok(parsed) = json::parse(&raw) else {
                continue;
            };
            let fallback_name = fname.trim_end_matches(".json");
            let name = parsed
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(fallback_name)
                .to_string();
            let description = parsed
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let input_schema = parsed
                .get("inputSchema")
                .or_else(|| parsed.get("parameters"))
                .cloned()
                .unwrap_or(JsonValue::Null);
            out.push(PluginToolEntry {
                name_lower: name.to_ascii_lowercase(),
                name,
                server: dir_name.clone(),
                server_slug: server_slug.clone(),
                desc_lower: description.to_ascii_lowercase(),
                description,
                input_schema,
            });
        }
    }
    out
}

fn score_plugin_tool_match(tool: &PluginToolEntry, tokens: &[String]) -> i32 {
    if tokens.is_empty() {
        return 1;
    }
    let mut score = 0;
    for tok in tokens {
        if tool.name_lower == *tok {
            score += 10;
        } else if tool.name_lower.contains(tok.as_str()) {
            score += 5;
        }
        if tool.server_slug.contains(tok.as_str()) {
            score += 4;
        }
        if tool.desc_lower.contains(tok.as_str()) {
            score += 2;
        }
    }
    score
}

fn summarize_cf_servers(tools: &[CachedTool]) -> (Vec<JsonValue>, HashSet<String>) {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for t in tools {
        let key = if t.server_slug.is_empty() {
            "other".to_string()
        } else {
            t.server_slug.clone()
        };
        *counts.entry(key).or_insert(0) += 1;
    }
    let mut keys: Vec<String> = counts.keys().cloned().collect();
    keys.sort();
    let slugs: HashSet<String> = keys.iter().cloned().collect();
    let arr = keys
        .into_iter()
        .map(|k| {
            let c = counts.get(&k).copied().unwrap_or(0) as i64;
            JsonValue::obj(vec![
                ("name", JsonValue::str_val(k)),
                ("toolCount", JsonValue::int(c)),
            ])
        })
        .collect();
    (arr, slugs)
}

fn summarize_plugin_servers(tools: &[PluginToolEntry]) -> Vec<JsonValue> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for t in tools {
        *counts.entry(t.server.clone()).or_insert(0) += 1;
    }
    let mut keys: Vec<String> = counts.keys().cloned().collect();
    keys.sort();
    keys.into_iter()
        .map(|k| {
            let c = counts.get(&k).copied().unwrap_or(0) as i64;
            JsonValue::obj(vec![
                ("name", JsonValue::str_val(k)),
                ("toolCount", JsonValue::int(c)),
            ])
        })
        .collect()
}

fn score_tool_match(tool: &CachedTool, tokens: &[String]) -> i32 {
    if tokens.is_empty() {
        return 1;
    }
    let mut score = 0;
    for tok in tokens {
        if tool.name_lower == *tok {
            score += 10;
        } else if tool.name_lower.contains(tok.as_str()) {
            score += 5;
        }
        if tool.server_slug.contains(tok.as_str()) {
            score += 4;
        }
        if tool.desc_lower.contains(tok.as_str()) {
            score += 2;
        }
    }
    score
}

fn json_text_result(data: &JsonValue, is_error: bool) -> JsonValue {
    let mut obj = JsonValue::obj(vec![(
        "content",
        JsonValue::Array(vec![JsonValue::obj(vec![
            ("type", JsonValue::str_val("text")),
            ("text", JsonValue::str_val(data.serialize())),
        ])]),
    )]);
    if is_error {
        obj.set("isError", JsonValue::Bool(true));
    }
    obj
}

fn log_mcp_activity(
    source: &str,
    name: &str,
    server: &str,
    status: &str,
    duration_ms: u128,
    detail: &str,
) {
    let entry = JsonValue::obj(vec![
        ("ts", JsonValue::str_val(utc_now_iso())),
        ("kind", JsonValue::str_val("mcp")),
        ("source", JsonValue::str_val(source)),
        ("name", JsonValue::str_val(name)),
        ("server", JsonValue::str_val(server)),
        ("status", JsonValue::str_val(status)),
        ("durationMs", JsonValue::int(duration_ms as i64)),
        ("detail", JsonValue::str_val(detail)),
    ]);
    let _ = write_activity_entry(&entry);
}

fn send_raw_frame(state: &HubState, serialized: &str) {
    let mut out = state.stdout.lock().unwrap_or_else(|e| e.into_inner());
    if state.framing.load(Ordering::Relaxed) == 1 {
        let header = format!("Content-Length: {}\r\n\r\n", serialized.len());
        let _ = out.write_all(header.as_bytes());
        let _ = out.write_all(serialized.as_bytes());
    } else {
        let _ = out.write_all(serialized.as_bytes());
        let _ = out.write_all(b"\n");
    }
    let _ = out.flush();
}

fn send_frame(state: &HubState, obj: &JsonValue) {
    let serialized = obj.serialize();
    send_raw_frame(state, &serialized);
}

fn jsonrpc_result(id: &JsonValue, result: JsonValue) -> JsonValue {
    JsonValue::obj(vec![
        ("jsonrpc", JsonValue::str_val("2.0")),
        ("id", id.clone()),
        ("result", result),
    ])
}

fn jsonrpc_error(id: &JsonValue, code: i64, message: &str) -> JsonValue {
    JsonValue::obj(vec![
        ("jsonrpc", JsonValue::str_val("2.0")),
        ("id", id.clone()),
        (
            "error",
            JsonValue::obj(vec![
                ("code", JsonValue::int(code)),
                ("message", JsonValue::str_val(message)),
            ]),
        ),
    ])
}

fn handle_initialize(state: &HubState, msg: &JsonValue, msg_id: &JsonValue) -> JsonValue {
    {
        let (lock, _) = &state.init_state;
        let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
        *s = 1;
    }
    let _init_guard = InitGuard { state };

    if let Some(cname) = msg
        .get("params")
        .and_then(|p| p.get("clientInfo"))
        .and_then(|c| c.get("name"))
        .and_then(|n| n.as_str())
    {
        if !cname.is_empty() {
            let mut guard = state.client_name.lock().unwrap_or_else(|e| e.into_inner());
            *guard = cname.to_string();
        }
    }

    let req_params = msg.get("params").cloned().unwrap_or_else(|| {
        JsonValue::obj(vec![
            ("protocolVersion", JsonValue::str_val("2024-11-05")),
            ("capabilities", JsonValue::Object(Vec::new())),
            (
                "clientInfo",
                JsonValue::obj(vec![
                    ("name", JsonValue::str_val("9router-mcp-hub")),
                    ("version", JsonValue::str_val("1.0.0")),
                ]),
            ),
        ])
    });

    {
        let mut guard = state
            .last_init_params
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(req_params);
    }

    let pv = msg
        .get("params")
        .and_then(|p| p.get("protocolVersion"))
        .and_then(|v| v.as_str())
        .unwrap_or("2024-11-05");
    let mut tools_cap = JsonValue::Object(Vec::new());
    tools_cap.set("listChanged", JsonValue::Bool(true));
    let mut caps = JsonValue::Object(Vec::new());
    caps.set("tools", tools_cap);
    let result = JsonValue::obj(vec![
        ("protocolVersion", JsonValue::str_val(pv)),
        ("capabilities", caps),
        (
            "serverInfo",
            JsonValue::obj(vec![
                ("name", JsonValue::str_val("9router-mcp-hub")),
                ("version", JsonValue::str_val("1.0.0")),
            ]),
        ),
    ]);
    state.client_initialized.store(true, Ordering::Release);
    jsonrpc_result(msg_id, result)
}

fn format_tools_list_response(
    msg_id: &JsonValue,
    raw_tools: &[&str],
    include_code_mode: bool,
) -> String {
    let guide_json = guide_meta_tool().serialize();
    let discover_json = if include_code_mode {
        Some(mcp_discover_meta_tool().serialize())
    } else {
        None
    };
    let execute_json = if include_code_mode {
        Some(mcp_execute_meta_tool().serialize())
    } else {
        None
    };
    let id_json = msg_id.serialize();
    let extra_bytes = discover_json.as_ref().map_or(0, |s| s.len() + 1)
        + execute_json.as_ref().map_or(0, |s| s.len() + 1);
    let total_bytes: usize = 64
        + id_json.len()
        + guide_json.len()
        + extra_bytes
        + raw_tools.iter().map(|t| t.len() + 1).sum::<usize>();
    let mut out = String::with_capacity(total_bytes);
    out.push_str("{\"jsonrpc\":\"2.0\",\"id\":");
    out.push_str(&id_json);
    out.push_str(",\"result\":{\"tools\":[");
    out.push_str(&guide_json);
    if let Some(ref dj) = discover_json {
        out.push(',');
        out.push_str(dj);
    }
    if let Some(ref ej) = execute_json {
        out.push(',');
        out.push_str(ej);
    }
    for tool_json in raw_tools {
        out.push(',');
        out.push_str(tool_json);
    }
    out.push_str("]}}");
    out
}

fn handle_tools_list(state: &HubState, msg: &JsonValue, msg_id: &JsonValue) -> String {
    let params = msg.get("params");
    if params.and_then(|p| p.get("cursor")).is_some() {
        let mut req = JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("id", next_seq(state)),
            ("method", JsonValue::str_val("tools/list")),
        ]);
        if let Some(p) = params {
            req.set("params", p.clone());
        }
        return match post_mcp(state, &req, 30_000) {
            Ok(mut resp) => {
                resp.set("id", msg_id.clone());
                resp.serialize()
            }
            Err(e) => jsonrpc_error(msg_id, -32000, &e).serialize(),
        };
    }

    let mode_key = compute_mode_key(state);
    let include_code_mode = is_code_mode_active(state);
    let is_plain_list =
        params.is_none_or(|p| matches!(p, JsonValue::Object(entries) if entries.is_empty()));
    if is_plain_list {
        let rev_state = read_rev_state(&state.config.rev_file);
        let rev = rev_state.as_ref().and_then(|r| r.tools_rev.clone());
        let mode_only_rev = rev_state.as_ref().is_some_and(|r| r.mode_only);
        let mem_hit = {
            let guard = state.tools_cache.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().and_then(|cache| {
                if (cache.rev == rev || mode_only_rev)
                    && cache.fetched_at.elapsed() < TOOLS_CACHE_TTL
                {
                    Some(Arc::clone(&cache.tools))
                } else {
                    None
                }
            })
        };
        if let Some(tools) = mem_hit {
            let filtered = filter_tools_by_active_mode(state, &tools);
            let refs: Vec<&str> = filtered.iter().map(|t| t.raw_json.as_str()).collect();
            return format_tools_list_response(msg_id, &refs, include_code_mode);
        }

        if let Some(filtered_json) =
            read_filtered_disk_cache(state, rev.as_deref(), mode_only_rev, &mode_key)
        {
            let refs: Vec<&str> = filtered_json.iter().map(|s| s.as_str()).collect();
            return format_tools_list_response(msg_id, &refs, include_code_mode);
        }
    }

    match fetch_all_tools(state, params) {
        Ok(tools) => {
            let filtered = filter_tools_by_active_mode(state, &tools);
            let refs: Vec<&str> = filtered.iter().map(|t| t.raw_json.as_str()).collect();
            format_tools_list_response(msg_id, &refs, include_code_mode)
        }
        Err(err) => JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("id", msg_id.clone()),
            ("error", err),
        ])
        .serialize(),
    }
}

fn current_client_name(state: &HubState) -> String {
    let guard = state.client_name.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_empty() {
        "hub".to_string()
    } else {
        guard.clone()
    }
}

fn sanitize_call_mcp_args(state: &HubState, target_name: &str, call_args: &mut JsonValue) {
    if call_args.get("reason").is_none() {
        return;
    }
    let Ok(tools) = fetch_all_tools(state, None) else {
        return;
    };
    let Some(tool) = tools.iter().find(|t| t.name == target_name) else {
        return;
    };
    if !tool.accepts_reason {
        if let JsonValue::Object(entries) = call_args {
            entries.retain(|(k, _)| k != "reason");
        }
    }
}

fn handle_guide_tool_call(
    state: &HubState,
    msg: &JsonValue,
    msg_id: &JsonValue,
    start: Instant,
) -> JsonValue {
    let args = msg
        .get("params")
        .and_then(|p| p.get("arguments"))
        .filter(|v| matches!(v, JsonValue::Object(_)));
    let action = args
        .and_then(|a| a.get("action"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    if action == "search_mcp" {
        let tools = match fetch_all_tools(state, None) {
            Ok(t) => t,
            Err(err) => {
                return JsonValue::obj(vec![
                    ("jsonrpc", JsonValue::str_val("2.0")),
                    ("id", msg_id.clone()),
                    ("error", err),
                ]);
            }
        };
        let (cf_servers, cf_slugs) = summarize_cf_servers(&tools);
        let plugin_tools = scan_antigravity_plugin_tools(state, &cf_slugs);
        let plugin_servers = summarize_plugin_servers(&plugin_tools);
        let total_tools = (tools.len() + plugin_tools.len()) as i64;
        let total_servers = (cf_servers.len() + plugin_servers.len()) as i64;
        let query = args
            .and_then(|a| a.get("query"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let tokens: Vec<String> = query
            .to_ascii_lowercase()
            .split_whitespace()
            .map(|s| s.to_string())
            .collect();
        if tokens.is_empty() {
            return jsonrpc_result(
                msg_id,
                json_text_result(
                    &JsonValue::obj(vec![
                        ("count", JsonValue::int(0)),
                        ("totalTools", JsonValue::int(total_tools)),
                        ("totalServers", JsonValue::int(total_servers)),
                        ("contextforgeTools", JsonValue::int(tools.len() as i64)),
                        ("pluginTools", JsonValue::int(plugin_tools.len() as i64)),
                        ("servers", JsonValue::Array(cf_servers)),
                        ("pluginServers", JsonValue::Array(plugin_servers)),
                        ("tools", JsonValue::Array(Vec::new())),
                    ]),
                    false,
                ),
            );
        }
        let mut scored: Vec<(i32, JsonValue)> = Vec::new();
        for t in tools.iter() {
            let s = score_tool_match(t, &tokens);
            if s > 0 {
                let schema = t
                    .input_schema_json
                    .as_deref()
                    .and_then(|raw| json::parse(raw).ok())
                    .unwrap_or(JsonValue::Null);
                scored.push((
                    s,
                    JsonValue::obj(vec![
                        ("name", JsonValue::str_val(&t.name)),
                        ("server", JsonValue::str_val(&t.server_raw)),
                        ("description", JsonValue::str_val(&t.description)),
                        ("inputSchema", schema),
                        ("source", JsonValue::str_val("contextforge")),
                        ("callableViaGuide", JsonValue::Bool(true)),
                        ("invokeVia", JsonValue::str_val("9router_guide:call_mcp")),
                    ]),
                ));
            }
        }
        for pt in plugin_tools.iter() {
            let s = score_plugin_tool_match(pt, &tokens);
            if s > 0 {
                scored.push((
                    s,
                    JsonValue::obj(vec![
                        ("name", JsonValue::str_val(&pt.name)),
                        ("server", JsonValue::str_val(&pt.server)),
                        ("description", JsonValue::str_val(&pt.description)),
                        ("inputSchema", pt.input_schema.clone()),
                        ("source", JsonValue::str_val("antigravity-plugin")),
                        ("callableViaGuide", JsonValue::Bool(false)),
                        ("invokeVia", JsonValue::str_val("call_mcp_tool")),
                    ]),
                ));
            }
        }
        scored.sort_by(|a, b| b.0.cmp(&a.0));
        let ranked: Vec<JsonValue> = scored.into_iter().take(12).map(|(_, v)| v).collect();
        let count = ranked.len() as i64;
        return jsonrpc_result(
            msg_id,
            json_text_result(
                &JsonValue::obj(vec![
                    ("count", JsonValue::int(count)),
                    ("totalTools", JsonValue::int(total_tools)),
                    ("totalServers", JsonValue::int(total_servers)),
                    ("tools", JsonValue::Array(ranked)),
                ]),
                false,
            ),
        );
    }

    if action == "call_mcp" {
        let target_name = args
            .and_then(|a| a.get("toolName"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .unwrap_or("");
        if target_name.is_empty() || target_name == "9router_guide" {
            return jsonrpc_result(
                msg_id,
                json_text_result(
                    &JsonValue::obj(vec![("error", JsonValue::str_val("Invalid toolName"))]),
                    true,
                ),
            );
        }
        if let Ok(cf_tools) = fetch_all_tools(state, None) {
            let in_cf = cf_tools.iter().any(|t| t.name == target_name);
            if !in_cf {
                let (_, cf_slugs) = summarize_cf_servers(&cf_tools);
                let plugin_tools = scan_antigravity_plugin_tools(state, &cf_slugs);
                if let Some(pt) = plugin_tools.iter().find(|t| t.name == target_name) {
                    return jsonrpc_result(
                        msg_id,
                        json_text_result(
                            &JsonValue::obj(vec![
                                (
                                    "error",
                                    JsonValue::str_val(format!(
                                        "Tool \"{}\" is hosted by Antigravity plugin MCP \"{}\"; invoke it directly via call_mcp_tool(ServerName=\"{}\", ToolName=\"{}\")",
                                        target_name, pt.server, pt.server, target_name
                                    )),
                                ),
                                ("server", JsonValue::str_val(&pt.server)),
                                ("source", JsonValue::str_val("antigravity-plugin")),
                                ("invokeVia", JsonValue::str_val("call_mcp_tool")),
                            ]),
                            true,
                        ),
                    );
                }
            }
        }
        let mut call_args = args
            .and_then(|a| a.get("arguments"))
            .filter(|v| matches!(v, JsonValue::Object(_)))
            .cloned()
            .unwrap_or_else(|| JsonValue::Object(Vec::new()));
        sanitize_call_mcp_args(state, target_name, &mut call_args);
        let req = JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("id", next_seq(state)),
            ("method", JsonValue::str_val("tools/call")),
            (
                "params",
                JsonValue::obj(vec![
                    ("name", JsonValue::str_val(target_name)),
                    ("arguments", call_args.clone()),
                ]),
            ),
        ]);
        let cname = current_client_name(state);
        let source = format!("{}:guide", cname);
        let srv = infer_server(state, target_name);
        let srv_slug = normalize_server_slug(&srv);
        if state.circuit_breaker.is_open(&srv_slug, Instant::now()) {
            let msg_err = format!("MCP server circuit open: {} (cooldown 30s)", srv_slug);
            log_mcp_activity(
                &source,
                target_name,
                &srv,
                "error",
                start.elapsed().as_millis(),
                &msg_err,
            );
            return jsonrpc_error(msg_id, -32001, &msg_err);
        }
        return match post_mcp(state, &req, 180_000) {
            Ok(mut resp) => {
                let err_code = resp
                    .get("error")
                    .and_then(|e| e.get("code"))
                    .and_then(|c| c.as_i64());
                if err_code.is_some_and(|c| (-32099..=-32000).contains(&c) || c == -32603) {
                    state.circuit_breaker.record_failure(&srv_slug, Instant::now());
                } else {
                    state.circuit_breaker.record_success(&srv_slug);
                }
                let is_err = resp.get("error").is_some()
                    || resp
                        .get("result")
                        .and_then(|r| r.get("isError"))
                        .and_then(|v| v.as_bool())
                        == Some(true);
                let status = if is_err { "error" } else { "ok" };
                let detail = if is_err {
                    resp.get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .map(|s| redact_text(s, DETAIL_LIMIT))
                        .unwrap_or_else(|| format_args_detail(Some(&call_args)))
                } else {
                    format_args_detail(Some(&call_args))
                };
                log_mcp_activity(
                    &source,
                    target_name,
                    &srv,
                    status,
                    start.elapsed().as_millis(),
                    &detail,
                );
                resp.set("id", msg_id.clone());
                resp
            }
            Err(e) => {
                state.circuit_breaker.record_failure(&srv_slug, Instant::now());
                log_mcp_activity(
                    &source,
                    target_name,
                    &srv,
                    "error",
                    start.elapsed().as_millis(),
                    &redact_text(&e, DETAIL_LIMIT),
                );
                jsonrpc_error(msg_id, -32000, &e)
            }
        };
    }

    if matches!(action, "search_knowledge" | "read_asset" | "status") {
        let payload = match action {
            "search_knowledge" => {
                let q = args
                    .and_then(|a| a.get("query"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let mut obj = JsonValue::obj(vec![
                    ("action", JsonValue::str_val("search")),
                    ("q", JsonValue::str_val(q)),
                ]);
                if let Some(tab) = args.and_then(|a| a.get("tab")).and_then(|v| v.as_str()) {
                    if !tab.is_empty() {
                        obj.set("tab", JsonValue::str_val(tab));
                    }
                }
                obj
            }
            "read_asset" => {
                let t = args
                    .and_then(|a| a.get("type"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let id = args
                    .and_then(|a| a.get("id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                JsonValue::obj(vec![
                    ("action", JsonValue::str_val("read_asset")),
                    ("type", JsonValue::str_val(t)),
                    ("id", JsonValue::str_val(id)),
                ])
            }
            _ => JsonValue::obj(vec![("action", JsonValue::str_val("status"))]),
        };

        return match post_native_guide(state, &payload) {
            Ok(mut data) => {
                if action == "status" {
                    let parsed_state = read_control_state_safe(&state.config.control_state_file);
                    let (live_tools_count, live_servers, cf_slugs) =
                        match fetch_all_tools(state, None) {
                            Ok(t) => {
                                let (srvs, slugs) = summarize_cf_servers(&t);
                                (t.len() as i64, srvs, slugs)
                            }
                            Err(_) => (0, Vec::new(), HashSet::new()),
                        };
                    let plugin_tools = scan_antigravity_plugin_tools(state, &cf_slugs);
                    let plugin_servers = summarize_plugin_servers(&plugin_tools);
                    let live_servers_count = live_servers.len() as i64;
                    let plugin_tools_count = plugin_tools.len() as i64;
                    let ultra_lean = is_ultra_lean_from_state(state, parsed_state.as_ref());
                    let active_mode = parsed_state
                        .as_ref()
                        .and_then(|p| p.get("activeMode"))
                        .cloned()
                        .unwrap_or(JsonValue::Null);
                    let mode_locked = parsed_state
                        .as_ref()
                        .and_then(|p| p.get("modeLocked"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let auto_switch = parsed_state
                        .as_ref()
                        .and_then(|p| p.get("autoSwitchEnabled"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    data.set(
                        "mcpHub",
                        JsonValue::obj(vec![
                            ("liveToolsCount", JsonValue::int(live_tools_count)),
                            ("liveServersCount", JsonValue::int(live_servers_count)),
                            ("liveServers", JsonValue::Array(live_servers)),
                            ("pluginMcpToolsCount", JsonValue::int(plugin_tools_count)),
                            ("pluginMcpServers", JsonValue::Array(plugin_servers)),
                            ("ultraLeanMcp", JsonValue::Bool(ultra_lean)),
                            ("activeMode", active_mode),
                            ("modeLocked", JsonValue::Bool(mode_locked)),
                            ("autoSwitchEnabled", JsonValue::Bool(auto_switch)),
                        ]),
                    );
                }
                jsonrpc_result(msg_id, json_text_result(&data, false))
            }
            Err(err) => jsonrpc_result(
                msg_id,
                json_text_result(
                    &JsonValue::obj(vec![("error", JsonValue::str_val(err))]),
                    true,
                ),
            ),
        };
    }

    jsonrpc_result(
        msg_id,
        json_text_result(
            &JsonValue::obj(vec![(
                "error",
                JsonValue::str_val(format!("Unsupported action: {}", action)),
            )]),
            true,
        ),
    )
}

fn handle_local_method(method: &str, msg_id: &JsonValue) -> Option<JsonValue> {
    let result = match method {
        "resources/list" => JsonValue::obj(vec![("resources", JsonValue::Array(Vec::new()))]),
        "resources/templates/list" => {
            JsonValue::obj(vec![("resourceTemplates", JsonValue::Array(Vec::new()))])
        }
        "prompts/list" => JsonValue::obj(vec![("prompts", JsonValue::Array(Vec::new()))]),
        "ping" => JsonValue::Object(Vec::new()),
        _ => return None,
    };
    Some(jsonrpc_result(msg_id, result))
}

fn wait_for_init(state: &HubState) {
    let (lock, cvar) = &state.init_state;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
    while *s == 1 {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let res = cvar
            .wait_timeout(s, deadline.saturating_duration_since(now))
            .unwrap_or_else(|e| e.into_inner());
        s = res.0;
        if res.1.timed_out() {
            break;
        }
    }
}

fn handle_code_mode_tool_call(
    state: &HubState,
    msg: &JsonValue,
    msg_id: &JsonValue,
    meta_name: &str,
    start: Instant,
) -> JsonValue {
    let args = msg
        .get("params")
        .and_then(|p| p.get("arguments"))
        .cloned()
        .unwrap_or_else(|| JsonValue::Object(Vec::new()));

    if meta_name == "mcp_discover" {
        let query = args
            .get("query")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let limit = args
            .get("limit")
            .and_then(|v| v.as_i64())
            .unwrap_or(12)
            .clamp(1, 50) as usize;
        let all_tools = match fetch_all_tools(state, None) {
            Ok(t) => t,
            Err(err) => {
                return JsonValue::obj(vec![
                    ("jsonrpc", JsonValue::str_val("2.0")),
                    ("id", msg_id.clone()),
                    ("error", err),
                ]);
            }
        };
        let filtered = filter_tools_by_active_mode(state, &all_tools);
        let tokens: Vec<String> = query.split_whitespace().map(|s| s.to_string()).collect();
        let mut ranked: Vec<(i32, &CachedTool)> = filtered
            .into_iter()
            .filter_map(|t| {
                let s = score_tool_match(t, &tokens);
                if tokens.is_empty() || s > 0 {
                    Some((s, t))
                } else {
                    None
                }
            })
            .collect();
        if !tokens.is_empty() {
            ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
        }
        let items: Vec<JsonValue> = ranked
            .into_iter()
            .take(limit)
            .map(|(_, t)| {
                let single_line = t.description.replace(['\r', '\n'], " ");
                let summary = truncate_chars(single_line.trim(), 120);
                let qualified_name = if t.name.contains(':')
                    || t.name.contains('/')
                    || t.server_slug.is_empty()
                {
                    t.name.clone()
                } else {
                    format!("{}:{}", t.server_slug, t.name)
                };
                let schema = t
                    .input_schema_json
                    .as_deref()
                    .and_then(|s| json::parse(s).ok())
                    .unwrap_or_else(|| JsonValue::Object(Vec::new()));
                JsonValue::obj(vec![
                    ("qualifiedName", JsonValue::str_val(&qualified_name)),
                    ("name", JsonValue::str_val(&t.name)),
                    ("server", JsonValue::str_val(&t.server_raw)),
                    ("summary", JsonValue::str_val(&summary)),
                    ("inputSchema", schema),
                ])
            })
            .collect();
        log_mcp_activity(
            &current_client_name(state),
            "mcp_discover",
            "9router-mcp",
            "ok",
            start.elapsed().as_millis(),
            &format!("query={} count={}", redact_text(&query, 64), items.len()),
        );
        return jsonrpc_result(
            msg_id,
            json_text_result(
                &JsonValue::obj(vec![
                    ("count", JsonValue::int(items.len() as i64)),
                    ("tools", JsonValue::Array(items)),
                ]),
                false,
            ),
        );
    }

    let raw_tool = args
        .get("tool")
        .or_else(|| args.get("toolName"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let raw_server = args
        .get("server")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let (req_server, target_name) = if raw_server.is_empty() {
        if let Some((srv_part, tool_part)) = raw_tool.split_once(':') {
            (srv_part.trim(), tool_part.trim())
        } else {
            ("", raw_tool)
        }
    } else {
        (raw_server, raw_tool)
    };
    if target_name.is_empty()
        || target_name == "9router_guide"
        || target_name == "mcp_discover"
        || target_name == "mcp_execute"
    {
        return jsonrpc_result(
            msg_id,
            json_text_result(
                &JsonValue::obj(vec![(
                    "error",
                    JsonValue::str_val("Valid target tool name is required"),
                )]),
                true,
            ),
        );
    }

    let all_tools = match fetch_all_tools(state, None) {
        Ok(t) => t,
        Err(err) => {
            return JsonValue::obj(vec![
                ("jsonrpc", JsonValue::str_val("2.0")),
                ("id", msg_id.clone()),
                ("error", err),
            ]);
        }
    };
    let filtered = filter_tools_by_active_mode(state, &all_tools);
    let req_srv_slug = normalize_server_slug(req_server);
    let Some(matched) = filtered.into_iter().find(|t| {
        t.name == target_name
            && (req_server.is_empty() || t.server_slug == req_srv_slug || t.server_raw == req_server)
    }) else {
        return jsonrpc_result(
            msg_id,
            json_text_result(
                &JsonValue::obj(vec![(
                    "error",
                    JsonValue::str_val(format!(
                        "Tool not permitted in active catalog: {}",
                        target_name
                    )),
                )]),
                true,
            ),
        );
    };

    let srv_slug = matched.server_slug.clone();
    if state.circuit_breaker.is_open(&srv_slug, Instant::now()) {
        return jsonrpc_result(
            msg_id,
            json_text_result(
                &JsonValue::obj(vec![(
                    "error",
                    JsonValue::str_val(format!(
                        "MCP server circuit open: {} (cooldown 30s)",
                        srv_slug
                    )),
                )]),
                true,
            ),
        );
    }

    let mut call_args = args
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| JsonValue::Object(Vec::new()));
    sanitize_call_mcp_args(state, target_name, &mut call_args);
    let req = JsonValue::obj(vec![
        ("jsonrpc", JsonValue::str_val("2.0")),
        ("id", next_seq(state)),
        ("method", JsonValue::str_val("tools/call")),
        (
            "params",
            JsonValue::obj(vec![
                ("name", JsonValue::str_val(target_name)),
                ("arguments", call_args.clone()),
            ]),
        ),
    ]);
    match post_mcp(state, &req, 180_000) {
        Ok(mut resp) => {
            let err_code = resp
                .get("error")
                .and_then(|e| e.get("code"))
                .and_then(|c| c.as_i64());
            if err_code.is_some_and(|c| (-32099..=-32000).contains(&c) || c == -32603) {
                state.circuit_breaker.record_failure(&srv_slug, Instant::now());
            } else {
                state.circuit_breaker.record_success(&srv_slug);
            }
            let is_err = resp.get("error").is_some()
                || resp
                    .get("result")
                    .and_then(|r| r.get("isError"))
                    .and_then(|v| v.as_bool())
                    == Some(true);
            log_mcp_activity(
                &current_client_name(state),
                target_name,
                &matched.server_raw,
                if is_err { "error" } else { "ok" },
                start.elapsed().as_millis(),
                &format_args_detail(Some(&call_args)),
            );
            resp.set("id", msg_id.clone());
            resp
        }
        Err(e) => {
            state.circuit_breaker.record_failure(&srv_slug, Instant::now());
            log_mcp_activity(
                &current_client_name(state),
                target_name,
                &matched.server_raw,
                "error",
                start.elapsed().as_millis(),
                &redact_text(&e, DETAIL_LIMIT),
            );
            jsonrpc_error(msg_id, -32000, &e)
        }
    }
}

fn handle_message(state: &HubState, msg: JsonValue) {
    if !matches!(msg, JsonValue::Object(_)) {
        send_frame(
            state,
            &jsonrpc_error(&JsonValue::Null, -32600, "Invalid Request"),
        );
        return;
    }

    let method = msg
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let msg_id = msg.get("id").cloned();

    if msg_id.is_none()
        || matches!(msg_id, Some(JsonValue::Null))
        || method.starts_with("notifications/")
    {
        if method == "notifications/initialized" {
            state.client_initialized.store(true, Ordering::Release);
        }
        return;
    }
    let id_val = msg_id.unwrap();

    if method == "initialize" {
        send_frame(state, &handle_initialize(state, &msg, &id_val));
        return;
    }
    if let Some(resp) = handle_local_method(&method, &id_val) {
        send_frame(state, &resp);
        return;
    }

    wait_for_init(state);

    if method == "tools/list" {
        let raw = handle_tools_list(state, &msg, &id_val);
        send_raw_frame(state, &raw);
        return;
    }

    let is_tool_call = method == "tools/call";
    let start = Instant::now();

    if is_tool_call {
        let called_name = msg
            .get("params")
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if called_name == "9router_guide" {
            send_frame(state, &handle_guide_tool_call(state, &msg, &id_val, start));
            return;
        }
        if (called_name == "mcp_discover" || called_name == "mcp_execute")
            && is_code_mode_active(state)
        {
            send_frame(
                state,
                &handle_code_mode_tool_call(state, &msg, &id_val, called_name, start),
            );
            return;
        }
    }

    let tool_name = if is_tool_call {
        msg.get("params")
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string()
    } else {
        String::new()
    };
    let srv = if is_tool_call {
        infer_server(state, &tool_name)
    } else {
        String::new()
    };
    let srv_slug = normalize_server_slug(&srv);
    if is_tool_call && state.circuit_breaker.is_open(&srv_slug, Instant::now()) {
        let msg_err = format!("MCP server circuit open: {} (cooldown 30s)", srv_slug);
        log_mcp_activity(
            &current_client_name(state),
            &tool_name,
            &srv,
            "error",
            start.elapsed().as_millis(),
            &msg_err,
        );
        send_frame(state, &jsonrpc_error(&id_val, -32001, &msg_err));
        return;
    }

    let timeout_ms = if is_tool_call { 180_000 } else { 30_000 };
    let mut req_payload = JsonValue::obj(vec![
        ("jsonrpc", JsonValue::str_val("2.0")),
        ("id", next_seq(state)),
        ("method", JsonValue::str_val(&method)),
    ]);
    if let Some(params) = msg.get("params") {
        req_payload.set("params", params.clone());
    }

    match post_mcp(state, &req_payload, timeout_ms) {
        Ok(mut resp) => {
            if is_tool_call {
                let err_code = resp
                    .get("error")
                    .and_then(|e| e.get("code"))
                    .and_then(|c| c.as_i64());
                if err_code.is_some_and(|c| (-32099..=-32000).contains(&c) || c == -32603) {
                    state.circuit_breaker.record_failure(&srv_slug, Instant::now());
                } else {
                    state.circuit_breaker.record_success(&srv_slug);
                }
                let is_err = resp.get("error").is_some()
                    || resp
                        .get("result")
                        .and_then(|r| r.get("isError"))
                        .and_then(|v| v.as_bool())
                        == Some(true);
                let status = if is_err { "error" } else { "ok" };
                let detail = if is_err {
                    resp.get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .map(|s| redact_text(s, DETAIL_LIMIT))
                        .unwrap_or_else(|| {
                            format_args_detail(msg.get("params").and_then(|p| p.get("arguments")))
                        })
                } else {
                    format_args_detail(msg.get("params").and_then(|p| p.get("arguments")))
                };
                log_mcp_activity(
                    &current_client_name(state),
                    &tool_name,
                    &srv,
                    status,
                    start.elapsed().as_millis(),
                    &detail,
                );
            }
            resp.set("id", id_val);
            send_frame(state, &resp);
        }
        Err(err_msg) => {
            if is_tool_call {
                state.circuit_breaker.record_failure(&srv_slug, Instant::now());
                log_mcp_activity(
                    &current_client_name(state),
                    &tool_name,
                    &srv,
                    "error",
                    start.elapsed().as_millis(),
                    &redact_text(&err_msg, DETAIL_LIMIT),
                );
            }
            send_frame(state, &jsonrpc_error(&id_val, -32000, &err_msg));
        }
    }
}

fn dispatch_message(state: &Arc<HubState>, msg: JsonValue) {
    if msg.get("method").and_then(|v| v.as_str()) == Some("initialize") {
        let (lock, _) = &state.init_state;
        let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
        *s = 1;
    }
    let (lock, cvar) = &state.workers;
    let mut count = lock.lock().unwrap_or_else(|e| e.into_inner());
    while *count >= MAX_WORKERS {
        count = cvar.wait(count).unwrap_or_else(|e| e.into_inner());
    }
    *count += 1;
    drop(count);

    let st = Arc::clone(state);
    thread::spawn(move || {
        let _guard = WorkerGuard {
            state: Arc::clone(&st),
        };
        handle_message(&st, msg);
    });
}

struct FrameParser {
    buf: Vec<u8>,
}

impl FrameParser {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn feed(&mut self, chunk: &[u8]) -> Vec<(u8, JsonValue)> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        loop {
            let mut start = 0;
            while start < self.buf.len() && (self.buf[start] == b'\r' || self.buf[start] == b'\n') {
                start += 1;
            }
            if start > 0 {
                self.buf.drain(..start);
            }
            if self.buf.is_empty() {
                break;
            }

            let head_len = self.buf.len().min(64);
            let head_ascii = String::from_utf8_lossy(&self.buf[..head_len]);
            if head_ascii
                .get(..15)
                .is_some_and(|p| p.eq_ignore_ascii_case("content-length:"))
            {
                let (sep_idx, sep_len) =
                    if let Some(pos) = self.buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        (pos, 4)
                    } else if let Some(pos) = self.buf.windows(2).position(|w| w == b"\n\n") {
                        (pos, 2)
                    } else {
                        if self.buf.len() > 8192 {
                            self.buf.clear();
                        }
                        break;
                    };

                let header = String::from_utf8_lossy(&self.buf[..sep_idx]);
                let content_len = header.lines().find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        v.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                });
                let Some(len) = content_len else {
                    self.buf.drain(..sep_idx + sep_len);
                    continue;
                };
                if len > MAX_FRAME_BYTES {
                    self.buf.drain(..sep_idx + sep_len);
                    continue;
                }
                let total = sep_idx + sep_len + len;
                if self.buf.len() < total {
                    break;
                }
                let body_str =
                    String::from_utf8_lossy(&self.buf[sep_idx + sep_len..total]).into_owned();
                self.buf.drain(..total);
                if let Ok(val) = json::parse(&body_str) {
                    out.push((1, val));
                }
            } else {
                let Some(nl) = self.buf.iter().position(|&b| b == b'\n') else {
                    if self.buf.len() > MAX_FRAME_BYTES {
                        self.buf.clear();
                    }
                    break;
                };
                let line = String::from_utf8_lossy(&self.buf[..nl]).trim().to_string();
                self.buf.drain(..=nl);
                if line.starts_with('{') || line.starts_with('[') {
                    if let Ok(val) = json::parse(&line) {
                        out.push((0, val));
                    }
                }
            }
        }
        out
    }
}

fn spawn_rev_watcher(state: Arc<HubState>) {
    thread::spawn(move || {
        let mut last_rev = read_rev_state(&state.config.rev_file);
        let mut last_tools_rev = last_rev.as_ref().and_then(|r| r.tools_rev.clone());
        while !state.shutdown.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(500));
            if state.shutdown.load(Ordering::Acquire) {
                break;
            }
            let next_rev = read_rev_state(&state.config.rev_file);
            if let Some(ref next) = next_rev {
                if last_rev.as_ref() != Some(next) {
                    {
                        let mut ks = state.known_servers.lock().unwrap_or_else(|e| e.into_inner());
                        *ks = None;
                    }
                    if !next.mode_only && next.tools_rev != last_tools_rev {
                        let mut cache = state.tools_cache.lock().unwrap_or_else(|e| e.into_inner());
                        *cache = None;
                        last_tools_rev = next.tools_rev.clone();
                    }
                    last_rev = Some(next.clone());
                    if state.client_initialized.load(Ordering::Acquire) {
                        send_frame(
                            &state,
                            &JsonValue::obj(vec![
                                ("jsonrpc", JsonValue::str_val("2.0")),
                                (
                                    "method",
                                    JsonValue::str_val("notifications/tools/list_changed"),
                                ),
                            ]),
                        );
                    }
                }
            }
        }
    });
}

fn run() -> i32 {
    if env::args().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return 0;
    }

    let config = match build_config() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{}", e);
            return 1;
        }
    };

    let state = Arc::new(HubState {
        config,
        upstream_seq: AtomicU64::new(1),
        client_initialized: AtomicBool::new(false),
        upstream_initialized: AtomicBool::new(false),
        upstream_init_lock: Mutex::new(()),
        last_init_params: Mutex::new(None),
        init_state: (Mutex::new(0), Condvar::new()),
        client_name: Mutex::new("hub".to_string()),
        session_id: Mutex::new(None),
        known_servers: Mutex::new(None),
        tools_cache: Mutex::new(None),
        circuit_breaker: ServerCircuitBreaker::new(),
        framing: AtomicU8::new(0),
        stdout: Mutex::new(io::stdout()),
        workers: (Mutex::new(0), Condvar::new()),
        shutdown: AtomicBool::new(false),
    });

    spawn_rev_watcher(Arc::clone(&state));

    let mut parser = FrameParser::new();
    let mut stdin = io::stdin();
    let mut chunk = [0u8; 8192];
    loop {
        match stdin.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                for (mode, val) in parser.feed(&chunk[..n]) {
                    state.framing.store(mode, Ordering::Relaxed);
                    match val {
                        JsonValue::Array(items) => {
                            for item in items {
                                dispatch_message(&state, item);
                            }
                        }
                        other => dispatch_message(&state, other),
                    }
                }
            }
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }

    state.shutdown.store(true, Ordering::Release);
    let (lock, cvar) = &state.workers;
    let wait_deadline = Instant::now() + Duration::from_secs(5);
    let mut count = lock.lock().unwrap_or_else(|e| e.into_inner());
    while *count > 0 {
        let now = Instant::now();
        if now >= wait_deadline {
            break;
        }
        let res = cvar
            .wait_timeout(count, wait_deadline.saturating_duration_since(now))
            .unwrap_or_else(|e| e.into_inner());
        count = res.0;
        if res.1.timed_out() {
            break;
        }
    }
    0
}

fn main() {
    let code = std::panic::catch_unwind(run).unwrap_or(1);
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state(tmp_dir: &Path) -> HubState {
        HubState {
            config: Config {
                endpoint: McpEndpoint {
                    host: "127.0.0.1".to_string(),
                    port: 14444,
                    path: "/mcp".to_string(),
                },
                token: String::new(),
                rev_file: tmp_dir.join("mcp-tools.rev"),
                tools_cache_file: None,
                filtered_cache_dir: None,
                control_state_file: tmp_dir.join("control-state.json"),
                mcp_servers_file: tmp_dir.join("mcp-servers.json"),
                guide_port: 20128,
                ultra_lean_env: false,
                workspace_preset: "default".to_string(),
            },
            upstream_seq: AtomicU64::new(1),
            client_initialized: AtomicBool::new(false),
            upstream_initialized: AtomicBool::new(false),
            upstream_init_lock: Mutex::new(()),
            last_init_params: Mutex::new(None),
            init_state: (Mutex::new(0), Condvar::new()),
            client_name: Mutex::new("hub".to_string()),
            session_id: Mutex::new(None),
            known_servers: Mutex::new(Some(vec![
                "sequential-thinking".to_string(),
                "memory".to_string(),
                "time".to_string(),
                "github".to_string(),
            ])),
            tools_cache: Mutex::new(None),
            circuit_breaker: ServerCircuitBreaker::new(),
            framing: AtomicU8::new(0),
            stdout: Mutex::new(io::stdout()),
            workers: (Mutex::new(0), Condvar::new()),
            shutdown: AtomicBool::new(false),
        }
    }

    #[test]
    fn test_parse_sse_or_json() {
        let json_val = parse_sse_or_json(r#"{"jsonrpc":"2.0","id":1}"#, "application/json").unwrap();
        assert_eq!(json_val.get("id").and_then(|v| v.as_i64()), Some(1));

        let sse = concat!(
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"step\":1}}\n\n",
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":1,\n",
            "data: \"result\":{\"step\":2}}\n\n",
            "data: [DONE]\n\n"
        );
        let sse_val = parse_sse_or_json(sse, "text/event-stream; charset=utf-8").unwrap();
        assert_eq!(
            sse_val
                .get("result")
                .and_then(|r| r.get("step"))
                .and_then(|v| v.as_i64()),
            Some(2)
        );
    }

    #[test]
    fn test_frame_parser_jsonl_and_content_length() {
        let mut parser = FrameParser::new();
        let cl_body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let cl_msg = format!("Content-Length: {}\r\n\r\n{}", cl_body.len(), cl_body);
        let part1 = &cl_msg.as_bytes()[..18];
        let part2 = &cl_msg.as_bytes()[18..];
        assert!(parser.feed(part1).is_empty());
        let frames = parser.feed(part2);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].0, 1);
        assert_eq!(frames[0].1.get("id").and_then(|v| v.as_i64()), Some(1));

        let jsonl = b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n[{\"jsonrpc\":\"2.0\",\"id\":3}]\n";
        let frames2 = parser.feed(jsonl);
        assert_eq!(frames2.len(), 2);
        assert_eq!(frames2[0].0, 0);
        assert_eq!(frames2[0].1.get("id").and_then(|v| v.as_i64()), Some(2));
        assert!(matches!(frames2[1].1, JsonValue::Array(_)));
    }

    #[test]
    fn test_score_tool_match() {
        let tmp = env::temp_dir().join(format!("9router_hub_score_{}", std::process::id()));
        let state = test_state(&tmp);
        let t1 = CachedTool::from_value(
            &state,
            &JsonValue::obj(vec![
                ("name", JsonValue::str_val("github-search-issues")),
                ("description", JsonValue::str_val("Search GitHub issues")),
            ]),
        );
        let t2 = CachedTool::from_value(
            &state,
            &JsonValue::obj(vec![
                ("name", JsonValue::str_val("memory-read-graph")),
                ("description", JsonValue::str_val("Read memory graph")),
            ]),
        );
        let tokens = vec!["github".to_string(), "issues".to_string()];
        assert!(score_tool_match(&t1, &tokens) > score_tool_match(&t2, &tokens));
        assert_eq!(score_tool_match(&t2, &[]), 1);
    }

    #[test]
    fn test_filter_ultra_lean_and_active_servers() {
        let tmp = env::temp_dir().join(format!("9router_hub_filter_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let state = test_state(&tmp);

        let raw_tools = vec![
            JsonValue::obj(vec![("name", JsonValue::str_val("time-get-current-time"))]),
            JsonValue::obj(vec![("name", JsonValue::str_val("github-create-issue"))]),
            JsonValue::obj(vec![("name", JsonValue::str_val("memory-search-nodes"))]),
            JsonValue::obj(vec![("name", JsonValue::str_val("9router_guide"))]),
        ];
        let tools: Vec<CachedTool> = raw_tools
            .iter()
            .map(|t| CachedTool::from_value(&state, t))
            .collect();

        fs::write(&state.config.control_state_file, r#"{"ultraLeanMcp":true}"#).unwrap();
        let lean = filter_tools_by_active_mode(&state, &tools);
        let lean_names: Vec<&str> = lean.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(
            lean_names,
            vec!["time-get-current-time", "memory-search-nodes"]
        );

        fs::write(
            &state.config.control_state_file,
            r#"{"ultraLeanMcp":false,"activeMcpServers":["github"]}"#,
        )
        .unwrap();
        let active = filter_tools_by_active_mode(&state, &tools);
        let active_names: Vec<&str> = active.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(active_names, vec!["github-create-issue"]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_env_file_loading_and_url_validation() {
        let tmp = env::temp_dir().join(format!("9router_hub_env_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let env_path = tmp.join("test.env");
        fs::write(
            &env_path,
            "# comment\nTEST_HUB_A=\"hello\"\nTEST_HUB_B='world'\nTEST_HUB_EXISTING=override\n",
        )
        .unwrap();
        env::set_var("TEST_HUB_EXISTING", "keep");
        load_env_file(&env_path);
        assert_eq!(env::var("TEST_HUB_A").unwrap(), "hello");
        assert_eq!(env::var("TEST_HUB_B").unwrap(), "world");
        assert_eq!(env::var("TEST_HUB_EXISTING").unwrap(), "keep");

        assert!(parse_mcp_url("http://127.0.0.1:14444/mcp").is_ok());
        assert!(parse_mcp_url("http://[::1]:14444/mcp").is_ok());
        assert!(parse_mcp_url("https://127.0.0.1:14444/mcp").is_err());
        assert!(parse_mcp_url("http://example.com/mcp").is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_disk_tools_cache_and_rev_invalidation() {
        let tmp = env::temp_dir().join(format!("9router_hub_disk_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let cache_file = tmp.join("cache").join("mcp-hub-tools.json");
        let mut state = test_state(&tmp);
        state.config.tools_cache_file = Some(cache_file.clone());

        let raw_tools = vec![
            JsonValue::obj(vec![
                ("name", JsonValue::str_val("github-search-issues")),
                ("description", JsonValue::str_val("Search issues")),
            ]),
        ];
        write_disk_tools_cache(&cache_file, Some("rev-1"), &raw_tools);
        let hit = read_disk_tools_cache(&state, Some("rev-1"), false);
        assert!(hit.is_some());
        assert_eq!(hit.unwrap().len(), 1);

        let miss = read_disk_tools_cache(&state, Some("rev-2"), false);
        assert!(miss.is_none());

        let mode_hit = read_disk_tools_cache(&state, Some("mode:lean"), true);
        assert!(mode_hit.is_some());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_local_methods_and_initialize_capability_stripping() {
        let id = JsonValue::int(7);
        let res_list = handle_local_method("resources/list", &id).unwrap();
        assert!(res_list.get("result").and_then(|r| r.get("resources")).and_then(|v| v.as_array()).is_some());
        let tmpl_list = handle_local_method("resources/templates/list", &id).unwrap();
        assert!(tmpl_list.get("result").and_then(|r| r.get("resourceTemplates")).and_then(|v| v.as_array()).is_some());
        let prompts = handle_local_method("prompts/list", &id).unwrap();
        assert!(prompts.get("result").and_then(|r| r.get("prompts")).and_then(|v| v.as_array()).is_some());
        let ping = handle_local_method("ping", &id).unwrap();
        assert!(matches!(ping.get("result"), Some(JsonValue::Object(e)) if e.is_empty()));
        assert!(handle_local_method("tools/call", &id).is_none());

        let tmp = env::temp_dir().join(format!("9router_hub_init_{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        let mut state = test_state(&tmp);
        state.config.endpoint.port = 1;
        let msg = JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("id", JsonValue::int(1)),
            ("method", JsonValue::str_val("initialize")),
        ]);
        let resp = handle_initialize(&state, &msg, &JsonValue::int(1));
        let caps = resp.get("result").and_then(|r| r.get("capabilities")).unwrap();
        assert!(caps.get("resources").is_none());
        assert!(caps.get("prompts").is_none());
        assert!(caps.get("tools").is_some());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_server_circuit_breaker() {
        let cb = ServerCircuitBreaker::new();
        let t0 = Instant::now();
        assert!(!cb.is_open("github", t0));
        cb.record_failure("github", t0);
        cb.record_failure("github", t0);
        assert!(!cb.is_open("github", t0));
        cb.record_failure("github", t0);
        assert!(cb.is_open("github", t0));
        assert!(!cb.is_open("memory", t0));

        cb.record_success("github");
        assert!(!cb.is_open("github", t0));

        cb.record_failure("github", t0);
        cb.record_failure("github", t0);
        cb.record_failure("github", t0);
        assert!(cb.is_open("github", t0));
        let t_half_open = t0 + Duration::from_secs(31);
        assert!(!cb.is_open("github", t_half_open));
        assert!(cb.is_open("github", t_half_open));
        cb.record_failure("github", t_half_open);
        assert!(cb.is_open("github", t_half_open + Duration::from_secs(1)));
        let t_next = t_half_open + Duration::from_secs(31);
        assert!(!cb.is_open("github", t_next));
        cb.record_success("github");
        assert!(!cb.is_open("github", t_next));
    }

    #[test]
    fn test_hub01_filtered_disk_cache_cold_start_and_invalidation() {
        let tmp = env::temp_dir().join(format!("9router_hub_filtered_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let cache_dir = tmp.join("cache");
        let full_file = cache_dir.join("mcp-hub-tools.json");
        let mut state = test_state(&tmp);
        state.config.tools_cache_file = Some(full_file);
        state.config.filtered_cache_dir = Some(cache_dir);
        fs::write(&state.config.rev_file, "rev-100\n").unwrap();
        fs::write(
            &state.config.control_state_file,
            r#"{"ultraLeanMcp":false,"activeMcpServers":["github"]}"#,
        )
        .unwrap();

        let t_gh = CachedTool::from_value(
            &state,
            &JsonValue::obj(vec![
                ("name", JsonValue::str_val("github-search-issues")),
                ("description", JsonValue::str_val("Search issues")),
            ]),
        );
        let mode_key = compute_mode_key(&state);
        assert_eq!(mode_key, "full|ro=false|mode=default|active:github");
        fs::write(
            &state.config.control_state_file,
            r#"{"ultraLeanMcp":true,"activeMode":"eco","activeMcpServers":["github"]}"#,
        )
        .unwrap();
        assert_eq!(compute_mode_key(&state), "ultra-lean|ro=true|mode=eco|active:github");
        fs::write(
            &state.config.control_state_file,
            r#"{"ultraLeanMcp":false,"activeMcpServers":["github"]}"#,
        )
        .unwrap();
        let filtered_file =
            compact_filtered_cache_path(&state, &mode_key, &state.config.workspace_preset)
                .unwrap();
        let full_mode_key = format!("{}@{}", mode_key, state.config.workspace_preset);
        write_filtered_disk_cache(&filtered_file, Some("rev-100"), &full_mode_key, &[&t_gh]);

        let list_req = JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("id", JsonValue::int(42)),
            ("method", JsonValue::str_val("tools/list")),
        ]);
        let resp_str = handle_tools_list(&state, &list_req, &JsonValue::int(42));
        let parsed = json::parse(&resp_str).unwrap();
        let tools = parsed
            .get("result")
            .and_then(|r| r.get("tools"))
            .and_then(|v| v.as_array())
            .unwrap();
        assert_eq!(tools.len(), 2);
        assert_eq!(
            tools[0].get("name").and_then(|v| v.as_str()),
            Some("9router_guide")
        );
        assert_eq!(
            tools[1].get("name").and_then(|v| v.as_str()),
            Some("github-search-issues")
        );

        let miss_mode =
            read_filtered_disk_cache(&state, Some("rev-100"), false, "ultra-lean");
        assert!(miss_mode.is_none());
        let miss_rev =
            read_filtered_disk_cache(&state, Some("rev-101"), false, &mode_key);
        assert!(miss_rev.is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_hub02_multiline_rev_invalidation() {
        let tmp = env::temp_dir().join(format!("9router_hub_rev_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let rev_path = tmp.join("mcp-tools.rev");
        fs::write(&rev_path, "mode:1700000000\n").unwrap();
        let r1 = read_rev_safe(&rev_path);
        assert!(is_mode_only_rev(r1.as_deref()));

        fs::write(&rev_path, "mode:1700000000\n{\"rev\":\"abc123\"}\n").unwrap();
        let r2 = read_rev_safe(&rev_path);
        assert!(!is_mode_only_rev(r2.as_deref()));
        assert_ne!(r1, r2);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_detect_workspace_preset_and_cache_isolation() {
        let tmp = env::temp_dir().join(format!("9router_hub_preset_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);

        let hw_dir = tmp.join("hw");
        let td_dir = tmp.join("td");
        let code_dir = tmp.join("code");
        let empty_dir = tmp.join("empty");
        fs::create_dir_all(&hw_dir).unwrap();
        fs::create_dir_all(&td_dir).unwrap();
        fs::create_dir_all(&code_dir).unwrap();
        fs::create_dir_all(&empty_dir).unwrap();

        fs::write(hw_dir.join("board.kicad_pro"), "{}").unwrap();
        fs::write(td_dir.join("scene.blend"), "").unwrap();
        fs::write(code_dir.join("Cargo.toml"), "").unwrap();

        assert_eq!(detect_workspace_preset(&hw_dir), "hardware");
        assert_eq!(detect_workspace_preset(&td_dir), "3d");
        assert_eq!(detect_workspace_preset(&code_dir), "code");
        assert_eq!(detect_workspace_preset(&empty_dir), "default");

        let cache_dir = tmp.join("cache");
        let mut s_hw = test_state(&tmp);
        s_hw.config.filtered_cache_dir = Some(cache_dir.clone());
        s_hw.config.workspace_preset = "hardware".to_string();

        let mut s_code = test_state(&tmp);
        s_code.config.filtered_cache_dir = Some(cache_dir);
        s_code.config.workspace_preset = "code".to_string();

        let p_hw = compact_filtered_cache_path(&s_hw, "all", &s_hw.config.workspace_preset).unwrap();
        let p_code =
            compact_filtered_cache_path(&s_code, "all", &s_code.config.workspace_preset).unwrap();
        assert_ne!(p_hw, p_code);
        assert!(p_hw
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("mcp-hub-active-"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_zero_network_local_initialize() {
        let tmp = env::temp_dir().join(format!("9router_hub_lazy_init_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let mut state = test_state(&tmp);
        state.config.endpoint.port = 1;
        let msg = JsonValue::obj(vec![
            ("jsonrpc", JsonValue::str_val("2.0")),
            ("id", JsonValue::int(9)),
            ("method", JsonValue::str_val("initialize")),
            (
                "params",
                JsonValue::obj(vec![("protocolVersion", JsonValue::str_val("2025-03-26"))]),
            ),
        ]);
        let t0 = Instant::now();
        let resp = handle_initialize(&state, &msg, &JsonValue::int(9));
        assert!(t0.elapsed() < Duration::from_millis(50));
        assert!(!state.upstream_initialized.load(Ordering::Acquire));
        assert!(state.client_initialized.load(Ordering::Acquire));
        assert_eq!(
            resp.get("result")
                .and_then(|r| r.get("protocolVersion"))
                .and_then(|v| v.as_str()),
            Some("2025-03-26")
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_sanitize_call_mcp_args_strips_unaccepted_reason() {
        let tmp = env::temp_dir().join(format!("9router_hub_reason_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let state = test_state(&tmp);

        let t_strict = CachedTool::from_value(
            &state,
            &JsonValue::obj(vec![
                ("name", JsonValue::str_val("chrome-devtools-list-pages")),
                (
                    "inputSchema",
                    JsonValue::obj(vec![
                        ("type", JsonValue::str_val("object")),
                        ("properties", JsonValue::Object(Vec::new())),
                        ("additionalProperties", JsonValue::Bool(false)),
                    ]),
                ),
            ]),
        );
        let t_reason = CachedTool::from_value(
            &state,
            &JsonValue::obj(vec![
                ("name", JsonValue::str_val("custom-reason-tool")),
                (
                    "inputSchema",
                    JsonValue::obj(vec![
                        ("type", JsonValue::str_val("object")),
                        (
                            "properties",
                            JsonValue::obj(vec![(
                                "reason",
                                JsonValue::obj(vec![("type", JsonValue::str_val("string"))]),
                            )]),
                        ),
                    ]),
                ),
            ]),
        );
        {
            let mut guard = state.tools_cache.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(ToolsCache {
                rev: None,
                fetched_at: Instant::now(),
                tools: Arc::new(vec![t_strict, t_reason]),
            });
        }

        let mut strict_args = JsonValue::obj(vec![
            ("reason", JsonValue::str_val("check tabs")),
            ("pageId", JsonValue::int(1)),
        ]);
        sanitize_call_mcp_args(&state, "chrome-devtools-list-pages", &mut strict_args);
        assert!(strict_args.get("reason").is_none());
        assert_eq!(strict_args.get("pageId").and_then(|v| v.as_i64()), Some(1));

        let mut reason_args = JsonValue::obj(vec![("reason", JsonValue::str_val("explicit"))]);
        sanitize_call_mcp_args(&state, "custom-reason-tool", &mut reason_args);
        assert_eq!(
            reason_args.get("reason").and_then(|v| v.as_str()),
            Some("explicit")
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_mcp_rev01_json_and_independent_tools_mode_rev() {
        let r1 = parse_rev_text(r#"{"toolsRev":"t-10","modeRev":"m-1","rev":"t-10"}"#);
        assert_eq!(r1.tools_rev.as_deref(), Some("t-10"));
        assert_eq!(r1.mode_rev.as_deref(), Some("m-1"));
        assert!(!r1.mode_only);

        let r2 = parse_rev_text(r#"{"toolsRev":"t-10","modeRev":"m-2"}"#);
        assert_eq!(r2.tools_rev, r1.tools_rev);
        assert_ne!(r2.mode_rev, r1.mode_rev);
        assert!(!r2.mode_only);

        let r3 = parse_rev_text(r#"{"toolsRev":"t-11","modeRev":"m-2"}"#);
        assert_ne!(r3.tools_rev, r2.tools_rev);

        let r_mode_only = parse_rev_text(r#"{"modeRev":"m-3"}"#);
        assert!(r_mode_only.mode_only);
        assert!(r_mode_only.tools_rev.is_none());

        let r_mode_null_tools = parse_rev_text(r#"{"toolsRev":null,"modeRev":1700,"rev":1700,"event":"mode/changed"}"#);
        assert!(r_mode_null_tools.mode_only);
        assert!(r_mode_null_tools.tools_rev.is_none());

        let r_mode_zero_tools = parse_rev_text(r#"{"toolsRev":0,"modeRev":1700,"rev":1700,"event":"mode/changed"}"#);
        assert!(r_mode_zero_tools.mode_only);
        assert!(r_mode_zero_tools.tools_rev.is_none());

        let r_plain = parse_rev_text("rev-legacy-42");
        assert_eq!(r_plain.tools_rev.as_deref(), Some("rev-legacy-42"));
        assert!(!r_plain.mode_only);
    }

    #[test]
    fn test_hub01_code_mode_discover_and_execute_validation() {
        let tmp_dir =
            env::temp_dir().join(format!("9router_hub_codemode_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).unwrap();
        let state = test_state(&tmp_dir);
        fs::write(
            &state.config.control_state_file,
            r#"{"ultraLeanMcp":true,"mode":"eco"}"#,
        )
        .unwrap();
        let t1 = CachedTool::from_value(
            &state,
            &json::parse(
                r#"{"name":"memory-search_nodes","description":"search memory","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}"#,
            )
            .unwrap(),
        );
        let t_unannotated = CachedTool::from_value(
            &state,
            &json::parse(
                r#"{"name":"memory-create_entities","description":"unannotated memory write","inputSchema":{"type":"object"}}"#,
            )
            .unwrap(),
        );
        let t2 = CachedTool::from_value(
            &state,
            &json::parse(
                r#"{"name":"git_commit","description":"commit changes","inputSchema":{"type":"object"}}"#,
            )
            .unwrap(),
        );
        let tools = Arc::new(vec![t1, t_unannotated, t2]);
        {
            let mut guard = state.tools_cache.lock().unwrap();
            *guard = Some(ToolsCache {
                rev: None,
                fetched_at: Instant::now(),
                tools,
            });
        }

        let discover_msg = json::parse(
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mcp_discover","arguments":{"query":"memory","limit":5}}}"#,
        )
        .unwrap();
        let discover_resp = handle_code_mode_tool_call(
            &state,
            &discover_msg,
            &JsonValue::int(1),
            "mcp_discover",
            Instant::now(),
        );
        let discover_text = discover_resp
            .get("result")
            .and_then(|r| r.get("content"))
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
            .and_then(|i| i.get("text"))
            .and_then(|t| t.as_str())
            .unwrap();
        let discover_json = json::parse(discover_text).unwrap();
        assert_eq!(discover_json.get("count").and_then(|v| v.as_i64()), Some(1));
        let first_qname = discover_json
            .get("tools")
            .and_then(|t| t.as_array())
            .and_then(|a| a.first())
            .and_then(|i| i.get("qualifiedName"))
            .and_then(|v| v.as_str());
        assert_eq!(first_qname, Some("memory:memory-search_nodes"));

        let blocked_exec = json::parse(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"mcp_execute","arguments":{"tool":"git_commit","arguments":{}}}}"#,
        )
        .unwrap();
        let blocked_resp = handle_code_mode_tool_call(
            &state,
            &blocked_exec,
            &JsonValue::int(2),
            "mcp_execute",
            Instant::now(),
        );
        assert_eq!(
            blocked_resp
                .get("result")
                .and_then(|r| r.get("isError"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_guide_dynamic_description_and_plugin_mcp_scan() {
        let desc = guide_meta_tool()
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        assert!(!desc.contains("817"));
        assert!(desc.contains("Antigravity"));

        let tmp_dir = env::temp_dir().join(format!("9router-hub-plugin-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp_dir);
        let r9_dir = tmp_dir.join(".9router");
        let ag_cad_dir = tmp_dir.join(".gemini").join("antigravity").join("mcp").join("cad_cad");
        let ag_old_dir = tmp_dir.join(".gemini").join("antigravity").join("mcp").join("9router-mcp");
        fs::create_dir_all(&r9_dir).unwrap();
        fs::create_dir_all(&ag_cad_dir).unwrap();
        fs::create_dir_all(&ag_old_dir).unwrap();
        fs::write(
            ag_cad_dir.join("sw_new_or_open_document.json"),
            r#"{"name":"sw_new_or_open_document","description":"Open SolidWorks part"}"#,
        )
        .unwrap();
        fs::write(
            ag_old_dir.join("9router_guide.json"),
            r#"{"name":"9router_guide","description":"Meta tool"}"#,
        )
        .unwrap();

        let mut state = test_state(&tmp_dir);
        state.config.mcp_servers_file = r9_dir.join("mcp-servers.json");
        let cf_slugs = HashSet::new();
        let plugin_tools = scan_antigravity_plugin_tools(&state, &cf_slugs);
        assert_eq!(plugin_tools.len(), 1);
        assert_eq!(plugin_tools[0].name, "sw_new_or_open_document");
        assert_eq!(plugin_tools[0].server, "cad_cad");
        assert!(score_plugin_tool_match(&plugin_tools[0], &["solidworks".to_string()]) > 0);

        let _ = fs::remove_dir_all(&tmp_dir);
    }
}
