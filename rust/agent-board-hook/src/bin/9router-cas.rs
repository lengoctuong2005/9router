use std::env;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process;

use agent_board_hook::cas::{
    audit_references, garbage_collect, get_blob, is_chronos_enabled, put_file,
    resolve_shadow_root, stats_objects, verify_blob, write_output_file,
};
use agent_board_hook::json::JsonValue;

const VERSION: &str = match option_env!("CARGO_PKG_VERSION") {
    Some(v) => v,
    None => "0.1.0",
};

#[derive(Debug, Clone, PartialEq, Eq)]
enum Command {
    Put {
        file: PathBuf,
        shadow_root: Option<PathBuf>,
        json: bool,
    },
    Get {
        hash: String,
        out: Option<PathBuf>,
        shadow_root: Option<PathBuf>,
        json: bool,
    },
    Verify {
        hash: String,
        shadow_root: Option<PathBuf>,
        json: bool,
    },
    Stats {
        shadow_root: Option<PathBuf>,
        json: bool,
    },
    Audit {
        shadow_root: Option<PathBuf>,
        json: bool,
    },
    Gc {
        shadow_root: Option<PathBuf>,
        min_age_secs: u64,
        confirm: bool,
        dry_run: bool,
        json: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ParseOutcome {
    Help(String),
    Version,
    Run(Command),
}

fn help_text() -> String {
    [
        "usage: 9router-cas [-h] [-V] [--shadow-root DIR] [--json] <command> ...",
        "",
        "9Router Local Content-Addressed Store CLI",
        "",
        "commands:",
        "  put FILE [--shadow-root DIR] [--json]",
        "  get SHA256 [--out FILE] [--shadow-root DIR] [--json]",
        "  verify SHA256 [--shadow-root DIR] [--json]",
        "  stats [--shadow-root DIR] [--json]",
        "  audit [--shadow-root DIR] [--json]",
        "  gc [--shadow-root DIR] [--min-age-secs N] [--dry-run] [--confirm] [--json]",
    ]
    .join("\n")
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

fn parse_args(args: &[String]) -> Result<ParseOutcome, String> {
    let mut shadow_root: Option<PathBuf> = None;
    let mut json = false;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-h" || a == "--help" {
            return Ok(ParseOutcome::Help(help_text()));
        }
        if a == "-V" || a == "--version" {
            return Ok(ParseOutcome::Version);
        }
        if a == "--json" {
            json = true;
            i += 1;
            continue;
        }
        if a == "--shadow-root" || a.starts_with("--shadow-root=") {
            let v = take_opt_val(args, &mut i, "--shadow-root")?;
            shadow_root = Some(PathBuf::from(v));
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
    let rest = &args[i + 1..];
    match cmd {
        "put" => {
            let mut file: Option<PathBuf> = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(ParseOutcome::Help(help_text()));
                } else if a == "--json" {
                    json = true;
                } else if a == "--shadow-root" || a.starts_with("--shadow-root=") {
                    let v = take_opt_val(rest, &mut j, "--shadow-root")?;
                    shadow_root = Some(PathBuf::from(v));
                } else if a.starts_with('-') {
                    return Err(format!("unrecognized arguments: {}", a));
                } else if file.is_none() {
                    file = Some(PathBuf::from(a));
                } else {
                    return Err(format!("unexpected argument: {}", a));
                }
                j += 1;
            }
            let file = file.ok_or_else(|| "put requires a file path".to_string())?;
            Ok(ParseOutcome::Run(Command::Put {
                file,
                shadow_root,
                json,
            }))
        }
        "get" => {
            let mut hash: Option<String> = None;
            let mut out: Option<PathBuf> = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(ParseOutcome::Help(help_text()));
                } else if a == "--json" {
                    json = true;
                } else if a == "--shadow-root" || a.starts_with("--shadow-root=") {
                    let v = take_opt_val(rest, &mut j, "--shadow-root")?;
                    shadow_root = Some(PathBuf::from(v));
                } else if a == "--out" || a.starts_with("--out=") {
                    let v = take_opt_val(rest, &mut j, "--out")?;
                    out = Some(PathBuf::from(v));
                } else if a.starts_with('-') {
                    return Err(format!("unrecognized arguments: {}", a));
                } else if hash.is_none() {
                    hash = Some(a.to_string());
                } else {
                    return Err(format!("unexpected argument: {}", a));
                }
                j += 1;
            }
            let hash = hash.ok_or_else(|| "get requires a sha256 digest".to_string())?;
            Ok(ParseOutcome::Run(Command::Get {
                hash,
                out,
                shadow_root,
                json,
            }))
        }
        "verify" => {
            let mut hash: Option<String> = None;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(ParseOutcome::Help(help_text()));
                } else if a == "--json" {
                    json = true;
                } else if a == "--shadow-root" || a.starts_with("--shadow-root=") {
                    let v = take_opt_val(rest, &mut j, "--shadow-root")?;
                    shadow_root = Some(PathBuf::from(v));
                } else if a.starts_with('-') {
                    return Err(format!("unrecognized arguments: {}", a));
                } else if hash.is_none() {
                    hash = Some(a.to_string());
                } else {
                    return Err(format!("unexpected argument: {}", a));
                }
                j += 1;
            }
            let hash = hash.ok_or_else(|| "verify requires a sha256 digest".to_string())?;
            Ok(ParseOutcome::Run(Command::Verify {
                hash,
                shadow_root,
                json,
            }))
        }
        "stats" => {
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(ParseOutcome::Help(help_text()));
                } else if a == "--json" {
                    json = true;
                } else if a == "--shadow-root" || a.starts_with("--shadow-root=") {
                    let v = take_opt_val(rest, &mut j, "--shadow-root")?;
                    shadow_root = Some(PathBuf::from(v));
                } else {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                j += 1;
            }
            Ok(ParseOutcome::Run(Command::Stats { shadow_root, json }))
        }
        "audit" => {
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(ParseOutcome::Help(help_text()));
                } else if a == "--json" {
                    json = true;
                } else if a == "--shadow-root" || a.starts_with("--shadow-root=") {
                    let v = take_opt_val(rest, &mut j, "--shadow-root")?;
                    shadow_root = Some(PathBuf::from(v));
                } else {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                j += 1;
            }
            Ok(ParseOutcome::Run(Command::Audit { shadow_root, json }))
        }
        "gc" => {
            let mut min_age_secs: u64 = 300;
            let mut confirm = false;
            let mut dry_run = false;
            let mut j = 0;
            while j < rest.len() {
                let a = rest[j].as_str();
                if a == "-h" || a == "--help" {
                    return Ok(ParseOutcome::Help(help_text()));
                } else if a == "--json" {
                    json = true;
                } else if a == "--confirm" {
                    confirm = true;
                } else if a == "--dry-run" {
                    dry_run = true;
                } else if a == "--min-age-secs" || a.starts_with("--min-age-secs=") {
                    let v = take_opt_val(rest, &mut j, "--min-age-secs")?;
                    min_age_secs = v
                        .parse::<u64>()
                        .map_err(|_| format!("invalid --min-age-secs value: {}", v))?;
                } else if a == "--shadow-root" || a.starts_with("--shadow-root=") {
                    let v = take_opt_val(rest, &mut j, "--shadow-root")?;
                    shadow_root = Some(PathBuf::from(v));
                } else {
                    return Err(format!("unrecognized arguments: {}", a));
                }
                j += 1;
            }
            if !confirm && !dry_run {
                return Err("gc requires --confirm or --dry-run".to_string());
            }
            Ok(ParseOutcome::Run(Command::Gc {
                shadow_root,
                min_age_secs,
                confirm,
                dry_run,
                json,
            }))
        }
        "delete" | "rm" | "prune" => {
            Err("gc/delete is disabled without an authoritative reference set".to_string())
        }
        other => Err(format!(
            "invalid choice: '{}' (choose from put, get, verify, stats, audit, gc)",
            other
        )),
    }
}

fn execute(cmd: Command) -> Result<(), String> {
    match cmd {
        Command::Put {
            file,
            shadow_root,
            json,
        } => {
            let root = resolve_shadow_root(shadow_root.as_deref());
            let res = put_file(&root, &file)?;
            if json {
                let obj = JsonValue::obj(vec![
                    ("sha256", JsonValue::str_val(&res.sha256)),
                    ("size", JsonValue::int(res.size as i64)),
                    ("path", JsonValue::str_val(res.path.to_string_lossy().as_ref())),
                    ("existed", JsonValue::Bool(res.existed)),
                ]);
                println!("{}", obj.serialize());
            } else {
                println!("{}", res.sha256);
            }
            Ok(())
        }
        Command::Get {
            hash,
            out,
            shadow_root,
            json,
        } => {
            if out.is_some() && !is_chronos_enabled() {
                return Err("CHRONOS_ENABLED=1 is required for CAS writes".to_string());
            }
            let root = resolve_shadow_root(shadow_root.as_deref());
            let bytes = get_blob(&root, &hash)?;
            if let Some(out_path) = out {
                let written = write_output_file(&out_path, &bytes)?;
                if json {
                    let obj = JsonValue::obj(vec![
                        ("sha256", JsonValue::str_val(&hash)),
                        ("size", JsonValue::int(bytes.len() as i64)),
                        ("out", JsonValue::str_val(written.to_string_lossy().as_ref())),
                    ]);
                    println!("{}", obj.serialize());
                } else {
                    println!("{}", written.display());
                }
            } else {
                let mut stdout = io::stdout().lock();
                stdout
                    .write_all(&bytes)
                    .map_err(|e| format!("stdout write failed: {}", e))?;
                stdout
                    .flush()
                    .map_err(|e| format!("stdout flush failed: {}", e))?;
            }
            Ok(())
        }
        Command::Verify {
            hash,
            shadow_root,
            json,
        } => {
            let root = resolve_shadow_root(shadow_root.as_deref());
            let res = verify_blob(&root, &hash)?;
            if json {
                let obj = JsonValue::obj(vec![
                    ("sha256", JsonValue::str_val(&res.sha256)),
                    ("size", JsonValue::int(res.size as i64)),
                    ("path", JsonValue::str_val(res.path.to_string_lossy().as_ref())),
                    ("valid", JsonValue::Bool(res.valid)),
                ]);
                println!("{}", obj.serialize());
            } else {
                println!("ok {} ({} bytes)", res.sha256, res.size);
            }
            Ok(())
        }
        Command::Stats { shadow_root, json } => {
            let root = resolve_shadow_root(shadow_root.as_deref());
            let res = stats_objects(&root)?;
            if json {
                let obj = JsonValue::obj(vec![
                    (
                        "objectsDir",
                        JsonValue::str_val(res.objects_dir.to_string_lossy().as_ref()),
                    ),
                    ("objectCount", JsonValue::int(res.object_count as i64)),
                    ("totalBytes", JsonValue::int(res.total_bytes as i64)),
                ]);
                println!("{}", obj.serialize());
            } else {
                println!(
                    "objects={} total_bytes={} dir={}",
                    res.object_count,
                    res.total_bytes,
                    res.objects_dir.display()
                );
            }
            Ok(())
        }
        Command::Audit { shadow_root, json } => {
            let root = resolve_shadow_root(shadow_root.as_deref());
            let res = audit_references(&root)?;
            if json {
                let coverage = JsonValue::obj(vec![
                    ("complete", JsonValue::Bool(res.complete)),
                    ("raceFree", JsonValue::Bool(res.race_free)),
                    (
                        "scannedSources",
                        JsonValue::Array(vec![
                            JsonValue::str_val("shadow-backup/*/*/manifest.json"),
                            JsonValue::str_val("shadow-backup/journals/*.json"),
                        ]),
                    ),
                    (
                        "unverifiedSources",
                        JsonValue::Array(vec![
                            JsonValue::str_val("sqlite_db"),
                            JsonValue::str_val("unmanifested_cas_puts"),
                            JsonValue::str_val("concurrent_writers"),
                            JsonValue::str_val("external_callers"),
                        ]),
                    ),
                    (
                        "manifestsScanned",
                        JsonValue::int(res.manifests_scanned as i64),
                    ),
                    (
                        "manifestsMalformed",
                        JsonValue::int(res.manifests_malformed as i64),
                    ),
                    ("journalsScanned", JsonValue::int(res.journals_scanned as i64)),
                    (
                        "journalsMalformed",
                        JsonValue::int(res.journals_malformed as i64),
                    ),
                    (
                        "invalidReferenceEntries",
                        JsonValue::int(res.invalid_reference_entries as i64),
                    ),
                ]);
                let obj = JsonValue::obj(vec![
                    ("readOnly", JsonValue::Bool(res.read_only)),
                    ("safeForGc", JsonValue::Bool(res.safe_for_gc)),
                    (
                        "shadowRoot",
                        JsonValue::str_val(res.shadow_root.to_string_lossy().as_ref()),
                    ),
                    (
                        "objectsDir",
                        JsonValue::str_val(res.objects_dir.to_string_lossy().as_ref()),
                    ),
                    ("objectCount", JsonValue::int(res.object_count as i64)),
                    ("totalBytes", JsonValue::int(res.total_bytes as i64)),
                    (
                        "referencedCount",
                        JsonValue::int(res.referenced_hashes.len() as i64),
                    ),
                    (
                        "referencedPresentCount",
                        JsonValue::int(res.referenced_present.len() as i64),
                    ),
                    (
                        "unreferencedLocalCount",
                        JsonValue::int(res.unreferenced_local.len() as i64),
                    ),
                    (
                        "unreferencedLocalBytes",
                        JsonValue::int(res.unreferenced_local_bytes as i64),
                    ),
                    (
                        "unreferencedLocal",
                        JsonValue::Array(
                            res.unreferenced_local
                                .iter()
                                .map(|s| JsonValue::str_val(s))
                                .collect(),
                        ),
                    ),
                    (
                        "missingBlobRefsCount",
                        JsonValue::int(res.missing_blob_refs.len() as i64),
                    ),
                    (
                        "missingBlobRefs",
                        JsonValue::Array(
                            res.missing_blob_refs
                                .iter()
                                .map(|s| JsonValue::str_val(s))
                                .collect(),
                        ),
                    ),
                    ("coverage", coverage),
                ]);
                println!("{}", obj.serialize());
            } else {
                println!(
                    "read_only={} safe_for_gc={} complete={} race_free={} objects={} total_bytes={} referenced={} referenced_present={} unreferenced_local={} unreferenced_local_bytes={} missing_blob_refs={} manifests_scanned={} manifests_malformed={} journals_scanned={} journals_malformed={} invalid_refs={}",
                    res.read_only,
                    res.safe_for_gc,
                    res.complete,
                    res.race_free,
                    res.object_count,
                    res.total_bytes,
                    res.referenced_hashes.len(),
                    res.referenced_present.len(),
                    res.unreferenced_local.len(),
                    res.unreferenced_local_bytes,
                    res.missing_blob_refs.len(),
                    res.manifests_scanned,
                    res.manifests_malformed,
                    res.journals_scanned,
                    res.journals_malformed,
                    res.invalid_reference_entries,
                );
            }
            Ok(())
        }
        Command::Gc {
            shadow_root,
            min_age_secs,
            confirm,
            dry_run,
            json,
        } => {
            let root = resolve_shadow_root(shadow_root.as_deref());
            let res = garbage_collect(&root, min_age_secs, confirm, dry_run)?;
            if json {
                let obj = JsonValue::obj(vec![
                    (
                        "shadowRoot",
                        JsonValue::str_val(res.shadow_root.to_string_lossy().as_ref()),
                    ),
                    ("dryRun", JsonValue::Bool(res.dry_run)),
                    ("minAgeSecs", JsonValue::int(res.min_age_secs as i64)),
                    ("auditedObjects", JsonValue::int(res.audited_objects as i64)),
                    (
                        "unreferencedCount",
                        JsonValue::int(res.unreferenced_count as i64),
                    ),
                    (
                        "skippedYoungCount",
                        JsonValue::int(res.skipped_young_count as i64),
                    ),
                    ("candidateBytes", JsonValue::int(res.candidate_bytes as i64)),
                    (
                        "candidateHashes",
                        JsonValue::Array(
                            res.candidate_hashes
                                .iter()
                                .map(|s| JsonValue::str_val(s))
                                .collect(),
                        ),
                    ),
                    ("deletedCount", JsonValue::int(res.deleted_count as i64)),
                    ("deletedBytes", JsonValue::int(res.deleted_bytes as i64)),
                    (
                        "staleTmpCandidates",
                        JsonValue::int(res.stale_tmp_candidates as i64),
                    ),
                    (
                        "staleTmpDeleted",
                        JsonValue::int(res.stale_tmp_deleted as i64),
                    ),
                ]);
                println!("{}", obj.serialize());
            } else {
                println!(
                    "dry_run={} min_age_secs={} audited={} unreferenced={} skipped_young={} candidate_bytes={} deleted={} deleted_bytes={} stale_tmp_candidates={} stale_tmp_deleted={}",
                    res.dry_run,
                    res.min_age_secs,
                    res.audited_objects,
                    res.unreferenced_count,
                    res.skipped_young_count,
                    res.candidate_bytes,
                    res.deleted_count,
                    res.deleted_bytes,
                    res.stale_tmp_candidates,
                    res.stale_tmp_deleted,
                );
            }
            Ok(())
        }
    }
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
        ParseOutcome::Help(text) => println!("{}", text),
        ParseOutcome::Version => println!("9router-cas {}", VERSION),
        ParseOutcome::Run(cmd) => {
            if let Err(err) = execute(cmd) {
                eprintln!("error: {}", err);
                process::exit(1);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::sync::{Mutex, OnceLock};

    fn env_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "9router_cas_test_{}_{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_cli_rejects_gc_without_flags_and_delete() {
        let gc_err = parse_args(&["gc".to_string()]).unwrap_err();
        assert!(gc_err.contains("gc requires --confirm or --dry-run"));
        for sub in ["delete", "rm", "prune"] {
            let err = parse_args(&[sub.to_string()]).unwrap_err();
            assert!(err.contains("gc/delete is disabled"));
        }
    }

    #[test]
    fn test_gc_cli_parse() {
        let parsed = parse_args(&[
            "gc".to_string(),
            "--shadow-root".to_string(),
            "/tmp/example-shadow".to_string(),
            "--min-age-secs".to_string(),
            "60".to_string(),
            "--dry-run".to_string(),
            "--json".to_string(),
        ])
        .unwrap();
        assert_eq!(
            parsed,
            ParseOutcome::Run(Command::Gc {
                shadow_root: Some(PathBuf::from("/tmp/example-shadow")),
                min_age_secs: 60,
                confirm: false,
                dry_run: true,
                json: true,
            })
        );

        let default_age = parse_args(&["gc".to_string(), "--confirm".to_string()]).unwrap();
        assert_eq!(
            default_age,
            ParseOutcome::Run(Command::Gc {
                shadow_root: None,
                min_age_secs: 300,
                confirm: true,
                dry_run: false,
                json: false,
            })
        );
    }

    #[test]
    fn test_put_requires_chronos_enabled() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("optin");
        let file = dir.join("note.txt");
        fs::write(&file, b"hello chronos").unwrap();
        let shadow = dir.join("shadow");

        env::remove_var("CHRONOS_ENABLED");
        let err = put_file(&shadow, &file).unwrap_err();
        assert!(err.contains("CHRONOS_ENABLED=1"));
        assert!(!shadow.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_put_get_verify_stats_roundtrip_and_permissions() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("roundtrip");
        let file = dir.join("sample.txt");
        let content = b"raw-interoperable-bytes-for-node";
        fs::write(&file, content).unwrap();
        let shadow = dir.join("shadow");

        env::set_var("CHRONOS_ENABLED", "1");
        let put_res = put_file(&shadow, &file).unwrap();
        assert!(!put_res.existed);
        assert_eq!(put_res.size, content.len() as u64);
        assert!(put_res.path.ends_with(format!("objects/{}.blob", put_res.sha256)));

        #[cfg(unix)]
        {
            let obj_mode = fs::metadata(shadow.join("objects")).unwrap().permissions().mode() & 0o777;
            assert_eq!(obj_mode, 0o700);
            let blob_mode = fs::metadata(&put_res.path).unwrap().permissions().mode() & 0o777;
            assert_eq!(blob_mode, 0o600);
        }

        let got = get_blob(&shadow, &put_res.sha256).unwrap();
        assert_eq!(got, content);

        let verified = verify_blob(&shadow, &put_res.sha256).unwrap();
        assert!(verified.valid);
        assert_eq!(verified.size, content.len() as u64);

        let stats = stats_objects(&shadow).unwrap();
        assert_eq!(stats.object_count, 1);
        assert_eq!(stats.total_bytes, content.len() as u64);

        let out_file = dir.join("restored.txt");
        write_output_file(&out_file, &got).unwrap();
        assert_eq!(fs::read(&out_file).unwrap(), content);

        env::remove_var("CHRONOS_ENABLED");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_forbids_secrets_configs_gz_oversize_and_symlinks() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("security");
        let shadow = dir.join("shadow");
        env::set_var("CHRONOS_ENABLED", "1");

        for bad_name in [".env", ".env.local", ".vault-key", "secret.pem", "id_rsa", "settings.json", "archive.txt.gz"] {
            let p = dir.join(bad_name);
            fs::write(&p, b"sensitive").unwrap();
            assert!(put_file(&shadow, &p).is_err(), "expected rejection for {}", bad_name);
        }

        let big = dir.join("big.bin");
        fs::write(&big, vec![b'a'; (5 * 1024 * 1024) + 1]).unwrap();
        assert!(put_file(&shadow, &big).is_err());

        #[cfg(unix)]
        {
            let real = dir.join("real.txt");
            fs::write(&real, b"ok").unwrap();
            let link = dir.join("link.txt");
            symlink(&real, &link).unwrap();
            assert!(put_file(&shadow, &link).is_err());
        }

        assert!(get_blob(&shadow, "../etc/passwd").is_err());
        assert!(verify_blob(&shadow, "ABCD".repeat(16).as_str()).is_err());

        env::remove_var("CHRONOS_ENABLED");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_verify_detects_corruption() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("corrupt");
        let file = dir.join("data.txt");
        fs::write(&file, b"original").unwrap();
        let shadow = dir.join("shadow");

        env::set_var("CHRONOS_ENABLED", "1");
        let put_res = put_file(&shadow, &file).unwrap();
        fs::write(&put_res.path, b"tampered").unwrap();
        let err = verify_blob(&shadow, &put_res.sha256).unwrap_err();
        assert!(err.contains("digest mismatch"));

        env::remove_var("CHRONOS_ENABLED");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_get_out_requires_chronos_enabled() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("get_out_gate");
        let file = dir.join("sample.txt");
        fs::write(&file, b"payload").unwrap();
        let shadow = dir.join("shadow");

        env::set_var("CHRONOS_ENABLED", "1");
        let put_res = put_file(&shadow, &file).unwrap();
        env::remove_var("CHRONOS_ENABLED");

        let out_file = dir.join("should_not_exist.txt");
        let err = execute(Command::Get {
            hash: put_res.sha256,
            out: Some(out_file.clone()),
            shadow_root: Some(shadow),
            json: false,
        })
        .unwrap_err();
        assert!(err.contains("CHRONOS_ENABLED=1"));
        assert!(!out_file.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_audit_cli_parse() {
        let parsed = parse_args(&[
            "audit".to_string(),
            "--json".to_string(),
            "--shadow-root".to_string(),
            "/tmp/example-shadow".to_string(),
        ])
        .unwrap();
        assert_eq!(
            parsed,
            ParseOutcome::Run(Command::Audit {
                shadow_root: Some(PathBuf::from("/tmp/example-shadow")),
                json: true,
            })
        );
    }

    #[test]
    fn test_audit_missing_shadow_root_is_readonly() {
        let dir = temp_dir("audit_missing");
        let missing = dir.join("nonexistent_shadow");
        let res = audit_references(&missing).unwrap();
        assert!(!missing.exists());
        assert!(res.read_only);
        assert!(!res.safe_for_gc);
        assert!(!res.complete);
        assert!(!res.race_free);
        assert_eq!(res.object_count, 0);
        assert_eq!(res.total_bytes, 0);
        assert_eq!(res.manifests_scanned, 0);
        assert_eq!(res.journals_scanned, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_audit_real_blobs_manifests_and_journals() {
        let _guard = env_lock().lock().unwrap();
        let dir = temp_dir("audit_real");
        let shadow = dir.join("shadow");
        let f1 = dir.join("one.txt");
        let f2 = dir.join("two.txt");
        let f3 = dir.join("three.txt");
        fs::write(&f1, b"alpha-blob").unwrap();
        fs::write(&f2, b"beta-blob-longer").unwrap();
        fs::write(&f3, b"gamma-unreferenced").unwrap();

        env::set_var("CHRONOS_ENABLED", "1");
        let b1 = put_file(&shadow, &f1).unwrap();
        let b2 = put_file(&shadow, &f2).unwrap();
        let b3 = put_file(&shadow, &f3).unwrap();
        env::remove_var("CHRONOS_ENABLED");

        let missing_hash = "d".repeat(64);
        let manifest_dir = shadow.join("20261129").join("abcd1234abcd1234");
        fs::create_dir_all(&manifest_dir).unwrap();
        let manifest_json = format!(
            "{{\"id\":\"abcd1234abcd1234\",\"date\":\"20261129\",\"createdAt\":1,\"files\":[{{\"originalPath\":\"/tmp/one.txt\",\"sha256\":\"{}\"}},{{\"originalPath\":\"/tmp/missing.txt\",\"sha256\":\"{}\"}}]}}",
            b1.sha256, missing_hash
        );
        fs::write(manifest_dir.join("manifest.json"), manifest_json).unwrap();

        let journals_dir = shadow.join("journals");
        fs::create_dir_all(&journals_dir).unwrap();
        let journal_json = format!(
            "{{\"id\":\"j1\",\"status\":\"applied\",\"entries\":[{{\"originalPath\":\"/tmp/two.txt\",\"previousSha256\":null,\"targetSha256\":\"{}\"}}]}}",
            b2.sha256
        );
        fs::write(journals_dir.join("j1.json"), journal_json).unwrap();

        let res = audit_references(&shadow).unwrap();
        assert!(res.read_only);
        assert!(!res.safe_for_gc);
        assert!(!res.complete);
        assert!(!res.race_free);
        assert_eq!(res.object_count, 3);
        assert_eq!(res.total_bytes, b1.size + b2.size + b3.size);
        assert_eq!(res.manifests_scanned, 1);
        assert_eq!(res.manifests_malformed, 0);
        assert_eq!(res.journals_scanned, 1);
        assert_eq!(res.journals_malformed, 0);
        assert_eq!(res.invalid_reference_entries, 0);
        assert_eq!(res.unreferenced_local, vec![b3.sha256.clone()]);
        assert_eq!(res.unreferenced_local_bytes, b3.size);
        assert_eq!(res.missing_blob_refs, vec![missing_hash]);
        assert!(res.referenced_present.contains(&b1.sha256));
        assert!(res.referenced_present.contains(&b2.sha256));
        assert!(b1.path.exists() && b2.path.exists() && b3.path.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_audit_reports_malformed_invalid_and_symlinks() {
        let dir = temp_dir("audit_malformed");
        let shadow = dir.join("shadow");
        fs::create_dir_all(shadow.join("objects")).unwrap();

        let bad_manifest_dir = shadow.join("20261129").join("bad1");
        fs::create_dir_all(&bad_manifest_dir).unwrap();
        fs::write(bad_manifest_dir.join("manifest.json"), b"{not-json").unwrap();

        let invalid_ref_dir = shadow.join("20261129").join("badref");
        fs::create_dir_all(&invalid_ref_dir).unwrap();
        fs::write(
            invalid_ref_dir.join("manifest.json"),
            b"{\"files\":[{\"sha256\":\"NOT_HEX\"},{\"other\":1}]}",
        )
        .unwrap();

        let journals_dir = shadow.join("journals");
        fs::create_dir_all(&journals_dir).unwrap();
        fs::write(journals_dir.join("bad.json"), b"{\"entries\":\"not-array\"}").unwrap();

        #[cfg(unix)]
        {
            let outside = dir.join("outside.json");
            fs::write(&outside, b"{\"files\":[]}").unwrap();
            let sym_dir = shadow.join("20261129").join("sym1");
            fs::create_dir_all(&sym_dir).unwrap();
            symlink(&outside, sym_dir.join("manifest.json")).unwrap();
        }

        let res = audit_references(&shadow).unwrap();
        assert!(res.read_only);
        assert!(!res.safe_for_gc);
        assert_eq!(res.manifests_scanned, 1);
        #[cfg(unix)]
        assert_eq!(res.manifests_malformed, 2);
        #[cfg(not(unix))]
        assert_eq!(res.manifests_malformed, 1);
        assert_eq!(res.journals_scanned, 0);
        assert_eq!(res.journals_malformed, 1);
        assert_eq!(res.invalid_reference_entries, 2);

        #[cfg(unix)]
        {
            let sym_shadow = dir.join("sym_shadow");
            fs::create_dir_all(&sym_shadow).unwrap();
            let target_objs = dir.join("real_objs");
            fs::create_dir_all(&target_objs).unwrap();
            symlink(&target_objs, sym_shadow.join("objects")).unwrap();
            assert!(audit_references(&sym_shadow).is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
