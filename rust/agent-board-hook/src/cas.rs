use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::io::AsRawFd;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::sha256::Sha256;

#[cfg(unix)]
const LOCK_SH: i32 = 1;
#[cfg(unix)]
const LOCK_EX: i32 = 2;
#[cfg(unix)]
const LOCK_UN: i32 = 8;

#[cfg(unix)]
extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}

pub const MAX_CAS_BYTES: u64 = 5 * 1024 * 1024;
const MAX_PATH_LEN: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PutResult {
    pub sha256: String,
    pub size: u64,
    pub path: PathBuf,
    pub existed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyResult {
    pub sha256: String,
    pub size: u64,
    pub path: PathBuf,
    pub valid: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatsResult {
    pub objects_dir: PathBuf,
    pub object_count: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuditResult {
    pub shadow_root: PathBuf,
    pub objects_dir: PathBuf,
    pub read_only: bool,
    pub safe_for_gc: bool,
    pub complete: bool,
    pub race_free: bool,
    pub object_count: u64,
    pub total_bytes: u64,
    pub manifests_scanned: u64,
    pub manifests_malformed: u64,
    pub journals_scanned: u64,
    pub journals_malformed: u64,
    pub invalid_reference_entries: u64,
    pub referenced_hashes: Vec<String>,
    pub referenced_present: Vec<String>,
    pub unreferenced_local: Vec<String>,
    pub unreferenced_local_bytes: u64,
    pub missing_blob_refs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GcResult {
    pub shadow_root: PathBuf,
    pub dry_run: bool,
    pub min_age_secs: u64,
    pub audited_objects: u64,
    pub unreferenced_count: u64,
    pub skipped_young_count: u64,
    pub candidate_bytes: u64,
    pub candidate_hashes: Vec<String>,
    pub deleted_count: u64,
    pub deleted_bytes: u64,
    pub stale_tmp_candidates: u64,
    pub stale_tmp_deleted: u64,
}

pub fn is_chronos_enabled() -> bool {
    env::var("CHRONOS_ENABLED")
        .ok()
        .is_some_and(|v| v.trim() == "1")
}

pub fn is_valid_sha256_hex(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn resolve_shadow_root(explicit: Option<&Path>) -> PathBuf {
    if let Some(p) = explicit {
        if !p.as_os_str().is_empty() {
            return p.to_path_buf();
        }
    }
    if let Ok(sr) = env::var("NINEROUTER_SHADOW_ROOT") {
        let t = sr.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    if let Ok(dd) = env::var("DATA_DIR") {
        let t = dd.trim();
        if !t.is_empty() {
            return PathBuf::from(t).join("shadow-backup");
        }
    }
    let home = env::var("NATIVE_CONTROL_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env::var("HOME").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "/tmp".to_string());
    PathBuf::from(home).join(".9router").join("shadow-backup")
}

fn is_forbidden_dir_component(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".ssh" | ".gnupg" | ".aws" | ".kube" | ".docker"
    )
}

pub fn is_secret_or_config_path(path: &Path) -> bool {
    for comp in path.components() {
        if let Component::Normal(seg) = comp {
            let s = seg.to_string_lossy();
            if is_forbidden_dir_component(&s) {
                return true;
            }
        }
    }
    let filename = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if filename.is_empty() {
        return true;
    }
    if filename == ".env" || filename.starts_with(".env.") || filename == ".vault-key" {
        return true;
    }
    if filename.starts_with("service-account") && filename.ends_with(".json") {
        return true;
    }
    if matches!(
        filename.as_str(),
        "credentials.json"
            | "secrets.json"
            | "secrets.yml"
            | "secrets.yaml"
            | ".npmrc"
            | ".pypirc"
            | ".netrc"
            | ".git-credentials"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
            | "settings.json"
            | "settings.local.json"
            | "claude_desktop_config.json"
            | "mcp_config.json"
            | "mcp.json"
            | "mcp.core.json"
            | "mcp.full.json"
            | "mcp_servers.json"
            | "custom3p-mcp-schemas.json"
            | "tsconfig.json"
            | "next.config.js"
            | "next.config.mjs"
            | "next.config.ts"
            | "vite.config.js"
            | "vite.config.ts"
            | "webpack.config.js"
            | "tailwind.config.js"
            | "tailwind.config.ts"
            | "eslint.config.mjs"
            | "eslint.config.js"
            | "cargo.toml"
            | "package.json"
            | "invariants.md"
            | ".gitconfig"
            | ".bashrc"
            | ".zshrc"
            | ".profile"
    ) {
        return true;
    }
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if matches!(
            ext.to_ascii_lowercase().as_str(),
            "pem" | "key" | "p12" | "pfx" | "jks" | "kdbx" | "sqlite" | "db"
        ) {
            return true;
        }
    }
    false
}

fn check_no_symlink_components(base: &Path, rel: &Path) -> Result<PathBuf, String> {
    let mut cur = base.to_path_buf();
    for comp in rel.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                return Err("parent directory traversal is forbidden".to_string());
            }
            Component::Normal(seg) => {
                cur.push(seg);
                if let Ok(meta) = fs::symlink_metadata(&cur) {
                    if meta.file_type().is_symlink() {
                        return Err("symlink escape is forbidden".to_string());
                    }
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err("unexpected path component".to_string());
            }
        }
    }
    Ok(cur)
}

fn validate_path_common(raw: &Path, must_exist: bool) -> Result<PathBuf, String> {
    let raw_str = raw.to_string_lossy();
    if raw_str.trim().is_empty() || raw_str.len() > MAX_PATH_LEN || raw_str.contains('\0') {
        return Err("invalid file path".to_string());
    }
    if raw_str.to_ascii_lowercase().ends_with(".gz") {
        return Err("gzip .gz files are not supported".to_string());
    }
    if is_secret_or_config_path(raw) {
        return Err("secret or protected config file is forbidden".to_string());
    }

    let resolved = if raw.is_absolute() {
        for comp in raw.components() {
            if matches!(comp, Component::ParentDir) {
                return Err("parent directory traversal is forbidden".to_string());
            }
        }
        let mut cur = PathBuf::new();
        for comp in raw.components() {
            cur.push(comp);
            if cur == Path::new("/") {
                continue;
            }
            if let Ok(meta) = fs::symlink_metadata(&cur) {
                if meta.file_type().is_symlink() {
                    return Err("symlink escape is forbidden".to_string());
                }
            }
        }
        raw.to_path_buf()
    } else {
        let cwd = env::current_dir().map_err(|_| "failed to resolve current directory".to_string())?;
        let abs = check_no_symlink_components(&cwd, raw)?;
        if must_exist {
            let canon_cwd = fs::canonicalize(&cwd).map_err(|_| "failed to canonicalize cwd".to_string())?;
            let canon_target =
                fs::canonicalize(&abs).map_err(|_| "failed to canonicalize target path".to_string())?;
            if !canon_target.starts_with(&canon_cwd) {
                return Err("path escapes working directory".to_string());
            }
        }
        abs
    };

    if must_exist {
        let meta = fs::symlink_metadata(&resolved).map_err(|e| format!("stat failed: {}", e))?;
        if meta.file_type().is_symlink() {
            return Err("symlink input is forbidden".to_string());
        }
        if !meta.file_type().is_file() {
            return Err("input path must be a regular file".to_string());
        }
    } else if let Ok(meta) = fs::symlink_metadata(&resolved) {
        if meta.file_type().is_symlink() {
            return Err("symlink output is forbidden".to_string());
        }
        if !meta.file_type().is_file() {
            return Err("output path must be a regular file".to_string());
        }
    }

    Ok(resolved)
}

fn ensure_not_symlink(path: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!("refusing symlink path: {}", path.display()));
        }
    }
    Ok(())
}

struct CasLockGuard {
    #[cfg(unix)]
    file: File,
}

#[cfg(unix)]
impl Drop for CasLockGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = flock(self.file.as_raw_fd(), LOCK_UN);
        }
    }
}

fn acquire_cas_lock(shadow_root: &Path, exclusive: bool) -> Result<CasLockGuard, String> {
    ensure_not_symlink(shadow_root)?;
    let root_meta = fs::symlink_metadata(shadow_root)
        .map_err(|e| format!("failed to stat shadow root: {}", e))?;
    if !root_meta.file_type().is_dir() {
        return Err("shadow root is not a directory".to_string());
    }
    let lock_path = shadow_root.join(".cas.lock");
    ensure_not_symlink(&lock_path)?;

    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        opts.custom_flags(0o400000);
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        opts.custom_flags(0o100000);
    }

    let file = opts
        .open(&lock_path)
        .map_err(|e| format!("failed to open lock file: {}", e))?;
    let meta = fs::symlink_metadata(&lock_path)
        .map_err(|e| format!("failed to stat lock file: {}", e))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("refusing non-regular lock file".to_string());
    }
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600));
        let op = if exclusive { LOCK_EX } else { LOCK_SH };
        loop {
            let rc = unsafe { flock(file.as_raw_fd(), op) };
            if rc == 0 {
                break;
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(format!("failed to acquire CAS lock: {}", err));
        }
        Ok(CasLockGuard { file })
    }
    #[cfg(not(unix))]
    {
        let _ = (file, exclusive);
        Ok(CasLockGuard {})
    }
}

fn ensure_safe_objects_dir(shadow_root: &Path) -> Result<PathBuf, String> {
    let sr_str = shadow_root.to_string_lossy();
    if sr_str.trim().is_empty() || sr_str.len() > MAX_PATH_LEN || sr_str.contains('\0') {
        return Err("invalid shadow root".to_string());
    }
    ensure_not_symlink(shadow_root)?;
    let objects_dir = shadow_root.join("objects");
    ensure_not_symlink(&objects_dir)?;
    fs::create_dir_all(&objects_dir).map_err(|e| format!("failed to create objects dir: {}", e))?;
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(shadow_root, fs::Permissions::from_mode(0o700));
        let _ = fs::set_permissions(&objects_dir, fs::Permissions::from_mode(0o700));
    }
    Ok(objects_dir)
}

fn atomic_write_private(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "target has no parent directory".to_string())?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_name = format!(".tmp-{}-{}", std::process::id(), nanos);
    let tmp_path = parent.join(tmp_name);

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);

    let mut file = opts
        .open(&tmp_path)
        .map_err(|e| format!("failed to create temp file: {}", e))?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("failed to write temp file: {}", e));
    }
    drop(file);

    #[cfg(unix)]
    let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));

    if let Err(e) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("failed to publish file atomically: {}", e));
    }
    Ok(())
}

pub fn put_file(shadow_root: &Path, file_path: &Path) -> Result<PutResult, String> {
    if !is_chronos_enabled() {
        return Err("CHRONOS_ENABLED=1 is required for CAS writes".to_string());
    }
    let resolved = validate_path_common(file_path, true)?;
    let meta = fs::symlink_metadata(&resolved).map_err(|e| format!("stat failed: {}", e))?;
    if meta.len() > MAX_CAS_BYTES {
        return Err("file exceeds 5 MiB limit".to_string());
    }

    let file = File::open(&resolved).map_err(|e| format!("failed to open file: {}", e))?;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_CAS_BYTES as usize));
    file.take(MAX_CAS_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("failed to read file: {}", e))?;
    if bytes.len() as u64 > MAX_CAS_BYTES {
        return Err("file exceeds 5 MiB limit".to_string());
    }

    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let hash = hasher.finalize_hex();

    let objects_dir = ensure_safe_objects_dir(shadow_root)?;
    let _lock = acquire_cas_lock(shadow_root, false)?;
    let blob_path = objects_dir.join(format!("{}.blob", hash));

    let existed = match fs::symlink_metadata(&blob_path) {
        Ok(m) => {
            if m.file_type().is_symlink() {
                return Err("refusing symlink object".to_string());
            }
            if !m.file_type().is_file() {
                return Err("object path is not a regular file".to_string());
            }
            true
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Err(e) => return Err(format!("object stat failed: {}", e)),
    };

    atomic_write_private(&blob_path, &bytes)?;
    Ok(PutResult {
        sha256: hash,
        size: bytes.len() as u64,
        path: blob_path,
        existed,
    })
}

fn get_blob_unlocked(shadow_root: &Path, hash: &str) -> Result<Vec<u8>, String> {
    if !is_valid_sha256_hex(hash) {
        return Err("invalid sha256 digest: expected 64 lowercase hex chars".to_string());
    }
    ensure_not_symlink(shadow_root)?;
    let objects_dir = shadow_root.join("objects");
    ensure_not_symlink(&objects_dir)?;
    let blob_path = objects_dir.join(format!("{}.blob", hash));
    let meta = fs::symlink_metadata(&blob_path).map_err(|e| format!("object not found: {}", e))?;
    if meta.file_type().is_symlink() {
        return Err("refusing symlink object".to_string());
    }
    if !meta.file_type().is_file() {
        return Err("object is not a regular file".to_string());
    }
    if meta.len() > MAX_CAS_BYTES {
        return Err("object exceeds 5 MiB limit".to_string());
    }

    let file = File::open(&blob_path).map_err(|e| format!("failed to open object: {}", e))?;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_CAS_BYTES as usize));
    file.take(MAX_CAS_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("failed to read object: {}", e))?;
    if bytes.len() as u64 > MAX_CAS_BYTES {
        return Err("object exceeds 5 MiB limit".to_string());
    }

    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual = hasher.finalize_hex();
    if actual != hash {
        return Err(format!("digest mismatch: expected {}, got {}", hash, actual));
    }
    Ok(bytes)
}

pub fn get_blob(shadow_root: &Path, hash: &str) -> Result<Vec<u8>, String> {
    if !is_valid_sha256_hex(hash) {
        return Err("invalid sha256 digest: expected 64 lowercase hex chars".to_string());
    }
    ensure_not_symlink(shadow_root)?;
    if !shadow_root.exists() {
        return Err("object not found: shadow root does not exist".to_string());
    }
    let _lock = acquire_cas_lock(shadow_root, false)?;
    get_blob_unlocked(shadow_root, hash)
}

pub fn write_output_file(out_path: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    if !is_chronos_enabled() {
        return Err("CHRONOS_ENABLED=1 is required for CAS writes".to_string());
    }
    let resolved = validate_path_common(out_path, false)?;
    if let Some(parent) = resolved.parent() {
        if !parent.exists() {
            return Err("output parent directory does not exist".to_string());
        }
    }
    atomic_write_private(&resolved, bytes)?;
    Ok(resolved)
}

pub fn verify_blob(shadow_root: &Path, hash: &str) -> Result<VerifyResult, String> {
    if !is_valid_sha256_hex(hash) {
        return Err("invalid sha256 digest: expected 64 lowercase hex chars".to_string());
    }
    ensure_not_symlink(shadow_root)?;
    if !shadow_root.exists() {
        return Err("object not found: shadow root does not exist".to_string());
    }
    let _lock = acquire_cas_lock(shadow_root, false)?;
    let bytes = get_blob_unlocked(shadow_root, hash)?;
    let blob_path = shadow_root.join("objects").join(format!("{}.blob", hash));
    Ok(VerifyResult {
        sha256: hash.to_string(),
        size: bytes.len() as u64,
        path: blob_path,
        valid: true,
    })
}

pub fn stats_objects(shadow_root: &Path) -> Result<StatsResult, String> {
    ensure_not_symlink(shadow_root)?;
    let objects_dir = shadow_root.join("objects");
    ensure_not_symlink(&objects_dir)?;
    if !objects_dir.exists() {
        return Ok(StatsResult {
            objects_dir,
            object_count: 0,
            total_bytes: 0,
        });
    }
    let mut object_count: u64 = 0;
    let mut total_bytes: u64 = 0;
    let entries = fs::read_dir(&objects_dir).map_err(|e| format!("failed to read objects dir: {}", e))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("dir entry error: {}", e))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with(".tmp-") {
            continue;
        }
        let Some(hash) = name_str.strip_suffix(".blob") else {
            continue;
        };
        if !is_valid_sha256_hex(hash) {
            continue;
        }
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            continue;
        }
        object_count += 1;
        total_bytes = total_bytes.saturating_add(meta.len());
    }
    Ok(StatsResult {
        objects_dir,
        object_count,
        total_bytes,
    })
}

fn read_json_file_bounded(path: &Path) -> Result<crate::json::JsonValue, ()> {
    let meta = fs::symlink_metadata(path).map_err(|_| ())?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > MAX_CAS_BYTES {
        return Err(());
    }
    let file = File::open(path).map_err(|_| ())?;
    let mut text = String::new();
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_CAS_BYTES as usize));
    file.take(MAX_CAS_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 > MAX_CAS_BYTES {
        return Err(());
    }
    text.push_str(std::str::from_utf8(&bytes).map_err(|_| ())?);
    crate::json::parse(&text)
}

pub fn audit_references(shadow_root: &Path) -> Result<AuditResult, String> {
    ensure_not_symlink(shadow_root)?;
    if !shadow_root.exists() {
        return audit_references_unlocked(shadow_root);
    }
    let _lock = acquire_cas_lock(shadow_root, false)?;
    audit_references_unlocked(shadow_root)
}

fn audit_references_unlocked(shadow_root: &Path) -> Result<AuditResult, String> {
    ensure_not_symlink(shadow_root)?;
    let objects_dir = shadow_root.join("objects");
    ensure_not_symlink(&objects_dir)?;
    let journals_dir = shadow_root.join("journals");
    ensure_not_symlink(&journals_dir)?;

    if !shadow_root.exists() {
        return Ok(AuditResult {
            shadow_root: shadow_root.to_path_buf(),
            objects_dir,
            read_only: true,
            safe_for_gc: false,
            complete: false,
            race_free: false,
            object_count: 0,
            total_bytes: 0,
            manifests_scanned: 0,
            manifests_malformed: 0,
            journals_scanned: 0,
            journals_malformed: 0,
            invalid_reference_entries: 0,
            referenced_hashes: Vec::new(),
            referenced_present: Vec::new(),
            unreferenced_local: Vec::new(),
            unreferenced_local_bytes: 0,
            missing_blob_refs: Vec::new(),
        });
    }

    let root_meta = fs::symlink_metadata(shadow_root)
        .map_err(|e| format!("failed to stat shadow root: {}", e))?;
    if !root_meta.file_type().is_dir() {
        return Err("shadow root is not a directory".to_string());
    }

    let mut objects: BTreeMap<String, u64> = BTreeMap::new();
    let mut total_bytes: u64 = 0;
    if objects_dir.exists() {
        let entries = fs::read_dir(&objects_dir)
            .map_err(|e| format!("failed to read objects dir: {}", e))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("dir entry error: {}", e))?;
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with(".tmp-") {
                continue;
            }
            let Some(hash) = name_str.strip_suffix(".blob") else {
                continue;
            };
            if !is_valid_sha256_hex(hash) {
                continue;
            }
            let meta = match fs::symlink_metadata(entry.path()) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                continue;
            }
            let len = meta.len();
            total_bytes = total_bytes.saturating_add(len);
            objects.insert(hash.to_string(), len);
        }
    }

    let mut referenced: BTreeSet<String> = BTreeSet::new();
    let mut manifests_scanned: u64 = 0;
    let mut manifests_malformed: u64 = 0;
    let mut journals_scanned: u64 = 0;
    let mut journals_malformed: u64 = 0;
    let mut invalid_reference_entries: u64 = 0;

    let root_entries =
        fs::read_dir(shadow_root).map_err(|e| format!("failed to read shadow root: {}", e))?;
    for date_entry in root_entries {
        let date_entry = date_entry.map_err(|e| format!("dir entry error: {}", e))?;
        let date_name = date_entry.file_name();
        let date_str = date_name.to_string_lossy();
        if date_str == "objects" || date_str == "journals" {
            continue;
        }
        let date_path = date_entry.path();
        let date_meta = match fs::symlink_metadata(&date_path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if date_meta.file_type().is_symlink() || !date_meta.file_type().is_dir() {
            continue;
        }
        let id_entries = match fs::read_dir(&date_path) {
            Ok(it) => it,
            Err(_) => continue,
        };
        for id_entry in id_entries {
            let Ok(id_entry) = id_entry else {
                continue;
            };
            let backup_dir = id_entry.path();
            let id_meta = match fs::symlink_metadata(&backup_dir) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if id_meta.file_type().is_symlink() || !id_meta.file_type().is_dir() {
                continue;
            }
            let manifest_path = backup_dir.join("manifest.json");
            match fs::symlink_metadata(&manifest_path) {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => {
                    manifests_malformed += 1;
                    continue;
                }
            }
            let Ok(parsed) = read_json_file_bounded(&manifest_path) else {
                manifests_malformed += 1;
                continue;
            };
            let Some(files) = parsed.get("files").and_then(|v| v.as_array()) else {
                manifests_malformed += 1;
                continue;
            };
            manifests_scanned += 1;
            for item in files {
                let Some(sha) = item.get("sha256").and_then(|v| v.as_str()) else {
                    invalid_reference_entries += 1;
                    continue;
                };
                if is_valid_sha256_hex(sha) {
                    referenced.insert(sha.to_string());
                } else {
                    invalid_reference_entries += 1;
                }
            }
        }
    }

    if journals_dir.exists() {
        let j_meta = fs::symlink_metadata(&journals_dir)
            .map_err(|e| format!("failed to stat journals dir: {}", e))?;
        if j_meta.file_type().is_dir() {
            let j_entries = fs::read_dir(&journals_dir)
                .map_err(|e| format!("failed to read journals dir: {}", e))?;
            for j_entry in j_entries {
                let j_entry = j_entry.map_err(|e| format!("dir entry error: {}", e))?;
                let name = j_entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with(".tmp-") || !name_str.ends_with(".json") {
                    continue;
                }
                let j_path = j_entry.path();
                let Ok(meta) = fs::symlink_metadata(&j_path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                    continue;
                }
                let Ok(parsed) = read_json_file_bounded(&j_path) else {
                    journals_malformed += 1;
                    continue;
                };
                let Some(entries) = parsed.get("entries").and_then(|v| v.as_array()) else {
                    journals_malformed += 1;
                    continue;
                };
                journals_scanned += 1;
                for item in entries {
                    if item.as_object().is_none() {
                        invalid_reference_entries += 1;
                        continue;
                    }
                    for key in ["targetSha256", "previousSha256"] {
                        if let Some(val) = item.get(key) {
                            if let Some(sha) = val.as_str() {
                                if is_valid_sha256_hex(sha) {
                                    referenced.insert(sha.to_string());
                                } else {
                                    invalid_reference_entries += 1;
                                }
                            } else if !matches!(val, crate::json::JsonValue::Null) {
                                invalid_reference_entries += 1;
                            }
                        }
                    }
                }
            }
        }
    }

    let mut referenced_present = Vec::new();
    let mut unreferenced_local = Vec::new();
    let mut unreferenced_local_bytes: u64 = 0;
    for (hash, size) in &objects {
        if referenced.contains(hash) {
            referenced_present.push(hash.clone());
        } else {
            unreferenced_local.push(hash.clone());
            unreferenced_local_bytes = unreferenced_local_bytes.saturating_add(*size);
        }
    }
    let missing_blob_refs: Vec<String> = referenced
        .iter()
        .filter(|h| !objects.contains_key(*h))
        .cloned()
        .collect();

    Ok(AuditResult {
        shadow_root: shadow_root.to_path_buf(),
        objects_dir,
        read_only: true,
        safe_for_gc: false,
        complete: false,
        race_free: false,
        object_count: objects.len() as u64,
        total_bytes,
        manifests_scanned,
        manifests_malformed,
        journals_scanned,
        journals_malformed,
        invalid_reference_entries,
        referenced_hashes: referenced.into_iter().collect(),
        referenced_present,
        unreferenced_local,
        unreferenced_local_bytes,
        missing_blob_refs,
    })
}

fn clean_stale_tmp_in_dir(
    dir: &Path,
    now: SystemTime,
    min_age_secs: u64,
    unlink: bool,
) -> Result<(u64, u64), String> {
    ensure_not_symlink(dir)?;
    if !dir.exists() {
        return Ok((0, 0));
    }
    let dir_meta = fs::symlink_metadata(dir).map_err(|e| format!("stat failed: {}", e))?;
    if !dir_meta.file_type().is_dir() {
        return Ok((0, 0));
    }
    let mut candidates: u64 = 0;
    let mut deleted: u64 = 0;
    let entries = fs::read_dir(dir).map_err(|e| format!("failed to read dir: {}", e))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("dir entry error: {}", e))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.starts_with(".tmp-") {
            continue;
        }
        let path = entry.path();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            continue;
        }
        let mtime = meta
            .modified()
            .map_err(|e| format!("failed to read mtime for {}: {}", path.display(), e))?;
        let age_secs = now.duration_since(mtime).unwrap_or(Duration::ZERO).as_secs();
        if age_secs < min_age_secs {
            continue;
        }
        candidates += 1;
        if unlink {
            fs::remove_file(&path)
                .map_err(|e| format!("failed to remove stale temp file {}: {}", path.display(), e))?;
            deleted += 1;
        }
    }
    Ok((candidates, deleted))
}

pub fn garbage_collect(
    shadow_root: &Path,
    min_age_secs: u64,
    confirm: bool,
    dry_run: bool,
) -> Result<GcResult, String> {
    if !confirm && !dry_run {
        return Err("gc requires --confirm or --dry-run".to_string());
    }
    let unlink = confirm && !dry_run;
    if unlink && !is_chronos_enabled() {
        return Err("CHRONOS_ENABLED=1 is required for CAS writes".to_string());
    }
    ensure_not_symlink(shadow_root)?;
    if !shadow_root.exists() {
        return Ok(GcResult {
            shadow_root: shadow_root.to_path_buf(),
            dry_run,
            min_age_secs,
            audited_objects: 0,
            unreferenced_count: 0,
            skipped_young_count: 0,
            candidate_bytes: 0,
            candidate_hashes: Vec::new(),
            deleted_count: 0,
            deleted_bytes: 0,
            stale_tmp_candidates: 0,
            stale_tmp_deleted: 0,
        });
    }

    let _lock = acquire_cas_lock(shadow_root, true)?;
    let audit = audit_references_unlocked(shadow_root)?;
    if audit.manifests_malformed > 0
        || audit.journals_malformed > 0
        || audit.invalid_reference_entries > 0
    {
        return Err(format!(
            "gc aborted: audit found malformed or invalid references (manifests_malformed={}, journals_malformed={}, invalid_reference_entries={})",
            audit.manifests_malformed, audit.journals_malformed, audit.invalid_reference_entries
        ));
    }

    let now = SystemTime::now();
    let (obj_tmp_cand, obj_tmp_del) =
        clean_stale_tmp_in_dir(&audit.objects_dir, now, min_age_secs, unlink)?;
    let (j_tmp_cand, j_tmp_del) =
        clean_stale_tmp_in_dir(&shadow_root.join("journals"), now, min_age_secs, unlink)?;

    let mut skipped_young_count: u64 = 0;
    let mut candidate_bytes: u64 = 0;
    let mut candidate_hashes = Vec::new();
    let mut deleted_count: u64 = 0;
    let mut deleted_bytes: u64 = 0;

    for hash in &audit.unreferenced_local {
        let blob_path = audit.objects_dir.join(format!("{}.blob", hash));
        let meta = fs::symlink_metadata(&blob_path)
            .map_err(|e| format!("object stat failed for {}: {}", hash, e))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return Err(format!("refusing non-regular object {}", hash));
        }
        let mtime = meta
            .modified()
            .map_err(|e| format!("failed to read mtime for {}: {}", hash, e))?;
        let age_secs = now.duration_since(mtime).unwrap_or(Duration::ZERO).as_secs();
        if age_secs < min_age_secs {
            skipped_young_count += 1;
            continue;
        }

        let bytes = get_blob_unlocked(shadow_root, hash)?;
        let size = bytes.len() as u64;
        candidate_bytes = candidate_bytes.saturating_add(size);
        candidate_hashes.push(hash.clone());

        if unlink {
            fs::remove_file(&blob_path)
                .map_err(|e| format!("failed to remove blob {}: {}", hash, e))?;
            deleted_count += 1;
            deleted_bytes = deleted_bytes.saturating_add(size);
        }
    }

    Ok(GcResult {
        shadow_root: shadow_root.to_path_buf(),
        dry_run,
        min_age_secs,
        audited_objects: audit.object_count,
        unreferenced_count: audit.unreferenced_local.len() as u64,
        skipped_young_count,
        candidate_bytes,
        candidate_hashes,
        deleted_count,
        deleted_bytes,
        stale_tmp_candidates: obj_tmp_cand.saturating_add(j_tmp_cand),
        stale_tmp_deleted: obj_tmp_del.saturating_add(j_tmp_del),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::sync::{Mutex, OnceLock};

    fn env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("9router_cas_unit_{}_{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_lock_permissions_symlink_rejection_and_contention() {
        let dir = temp_dir("lock");
        let shadow = dir.join("shadow");
        fs::create_dir_all(&shadow).unwrap();

        {
            let _g1 = acquire_cas_lock(&shadow, false).unwrap();
            let _g2 = acquire_cas_lock(&shadow, false).unwrap();
            let lock_path = shadow.join(".cas.lock");
            assert!(lock_path.exists());
            #[cfg(unix)]
            {
                let mode = fs::metadata(&lock_path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600);
                let probe = OpenOptions::new().read(true).write(true).open(&lock_path).unwrap();
                let rc = unsafe { flock(probe.as_raw_fd(), LOCK_EX | 4) };
                assert_eq!(rc, -1);
            }
        }

        #[cfg(unix)]
        {
            let lock_path = shadow.join(".cas.lock");
            let probe = OpenOptions::new().read(true).write(true).open(&lock_path).unwrap();
            let rc = unsafe { flock(probe.as_raw_fd(), LOCK_EX | 4) };
            assert_eq!(rc, 0);
            unsafe {
                let _ = flock(probe.as_raw_fd(), LOCK_UN);
            }
        }

        #[cfg(unix)]
        {
            let sym_shadow = dir.join("sym_shadow");
            fs::create_dir_all(&sym_shadow).unwrap();
            let outside = dir.join("outside.lock");
            fs::write(&outside, b"").unwrap();
            symlink(&outside, sym_shadow.join(".cas.lock")).unwrap();
            assert!(acquire_cas_lock(&sym_shadow, false).is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_gc_dry_run_and_confirm_preserves_referenced_and_young() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("gc_flow");
        let shadow = dir.join("shadow");
        let f_ref = dir.join("ref.txt");
        let f_old = dir.join("old.txt");
        let f_young = dir.join("young.txt");
        fs::write(&f_ref, b"referenced-content").unwrap();
        fs::write(&f_old, b"old-unreferenced-content").unwrap();
        fs::write(&f_young, b"young-unreferenced-content").unwrap();

        env::set_var("CHRONOS_ENABLED", "1");
        let b_ref = put_file(&shadow, &f_ref).unwrap();
        let b_old = put_file(&shadow, &f_old).unwrap();
        env::remove_var("CHRONOS_ENABLED");

        let manifest_dir = shadow.join("20261129").join("m1");
        fs::create_dir_all(&manifest_dir).unwrap();
        fs::write(
            manifest_dir.join("manifest.json"),
            format!(
                "{{\"files\":[{{\"sha256\":\"{}\"}}]}}",
                b_ref.sha256
            ),
        )
        .unwrap();

        let journals_dir = shadow.join("journals");
        fs::create_dir_all(&journals_dir).unwrap();
        let old_obj_tmp = shadow.join("objects").join(".tmp-stale-obj");
        let old_j_tmp = journals_dir.join(".tmp-stale-j");
        fs::write(&old_obj_tmp, b"tmp1").unwrap();
        fs::write(&old_j_tmp, b"tmp2").unwrap();

        std::thread::sleep(Duration::from_secs(2));

        env::set_var("CHRONOS_ENABLED", "1");
        let b_young = put_file(&shadow, &f_young).unwrap();
        env::remove_var("CHRONOS_ENABLED");

        let no_flags = garbage_collect(&shadow, 1, false, false).unwrap_err();
        assert!(no_flags.contains("--confirm"));

        let dry = garbage_collect(&shadow, 1, false, true).unwrap();
        assert!(dry.dry_run);
        assert_eq!(dry.audited_objects, 3);
        assert_eq!(dry.unreferenced_count, 2);
        assert_eq!(dry.skipped_young_count, 1);
        assert_eq!(dry.candidate_hashes, vec![b_old.sha256.clone()]);
        assert_eq!(dry.candidate_bytes, b_old.size);
        assert_eq!(dry.deleted_count, 0);
        assert_eq!(dry.stale_tmp_candidates, 2);
        assert_eq!(dry.stale_tmp_deleted, 0);
        assert!(b_old.path.exists());
        assert!(b_young.path.exists());
        assert!(b_ref.path.exists());
        assert!(old_obj_tmp.exists());
        assert!(old_j_tmp.exists());

        let err_chronos = garbage_collect(&shadow, 1, true, false).unwrap_err();
        assert!(err_chronos.contains("CHRONOS_ENABLED=1"));

        env::set_var("CHRONOS_ENABLED", "1");
        let res = garbage_collect(&shadow, 1, true, false).unwrap();
        env::remove_var("CHRONOS_ENABLED");

        assert!(!res.dry_run);
        assert_eq!(res.skipped_young_count, 1);
        assert_eq!(res.deleted_count, 1);
        assert_eq!(res.deleted_bytes, b_old.size);
        assert_eq!(res.candidate_hashes, vec![b_old.sha256.clone()]);
        assert_eq!(res.stale_tmp_deleted, 2);
        assert!(!b_old.path.exists());
        assert!(b_young.path.exists());
        assert!(b_ref.path.exists());
        assert!(!old_obj_tmp.exists());
        assert!(!old_j_tmp.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_gc_aborts_on_malformed_manifest() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("gc_malformed");
        let shadow = dir.join("shadow");
        let f = dir.join("blob.txt");
        fs::write(&f, b"keep-me-on-abort").unwrap();

        env::set_var("CHRONOS_ENABLED", "1");
        let b = put_file(&shadow, &f).unwrap();
        let bad_dir = shadow.join("20261129").join("broken");
        fs::create_dir_all(&bad_dir).unwrap();
        fs::write(bad_dir.join("manifest.json"), b"{bad-json").unwrap();

        let err = garbage_collect(&shadow, 0, true, false).unwrap_err();
        env::remove_var("CHRONOS_ENABLED");

        assert!(err.contains("gc aborted"));
        assert!(b.path.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
