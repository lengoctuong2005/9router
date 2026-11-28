#!/usr/bin/env python3
import argparse
from datetime import datetime, timezone
import difflib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import urllib.error
import urllib.request

HOOK_MARKER = "agent-board-hook.py"
RUST_HOOK_MARKER = "9router-agent-hook"

CLAUDE_EVENTS = (
    ("SessionStart", "session_start", ""),
    ("UserPromptSubmit", "user_prompt", ""),
    ("PreToolUse", "pre_tool", "*"),
    ("PostToolUse", "post_tool", "*"),
    ("Stop", "stop", ""),
    ("SessionEnd", "session_end", ""),
)

GEMINI_EVENTS = (
    ("SessionStart", "session_start", ""),
    ("BeforeAgent", "user_prompt", ""),
    ("BeforeTool", "pre_tool", "*"),
    ("AfterTool", "post_tool", "*"),
    ("SessionEnd", "session_end", ""),
)

HARNESS_SPECS = {
    "claude": (".claude", "settings.json", CLAUDE_EVENTS),
    "gemini": (".gemini", "settings.json", GEMINI_EVENTS),
}


def resolve_hook_script():
    return str((Path(__file__).resolve().parent / "agent-board-hook.py").resolve())


def resolve_hook_binary():
    candidate = (Path(__file__).resolve().parent / RUST_HOOK_MARKER).resolve()
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return str(candidate)
    return None


def resolve_hook_target(engine="auto"):
    if engine == "rust":
        binary = resolve_hook_binary()
        if not binary:
            raise FileNotFoundError(f"Rust hook binary not found: {Path(__file__).resolve().parent / RUST_HOOK_MARKER}")
        return binary, "rust"
    if engine == "python":
        return resolve_hook_script(), "python"
    binary = resolve_hook_binary()
    if binary:
        return binary, "rust"
    return resolve_hook_script(), "python"


def build_hook_command(hook_target, mode, harness, engine="python"):
    if engine == "rust" or str(hook_target).endswith(RUST_HOOK_MARKER):
        return f"{hook_target} {mode} --harness {harness}"
    return f"python3 -I {hook_target} {mode} --harness {harness}"


def build_hook_entry(hook_script, mode, harness, engine="python"):
    entry = {
        "type": "command",
        "command": build_hook_command(hook_script, mode, harness, engine=engine),
        "timeout": 10,
    }
    if harness == "gemini":
        entry["name"] = f"9router-agent-board-{mode}"
        entry["timeout"] = 10000
    return entry


def is_our_hook(hook_obj):
    if not isinstance(hook_obj, dict):
        return False
    cmd = str(hook_obj.get("command") or "")
    return HOOK_MARKER in cmd or RUST_HOOK_MARKER in cmd


def merge_hooks(settings, harness, hook_script, engine="python"):
    _, _, events = HARNESS_SPECS[harness]
    updated = json.loads(json.dumps(settings)) if isinstance(settings, dict) else {}
    hooks_root = updated.get("hooks")
    if not isinstance(hooks_root, dict):
        hooks_root = {}
    updated["hooks"] = hooks_root

    for event_name, mode, matcher in events:
        desired_hook = build_hook_entry(hook_script, mode, harness, engine=engine)
        groups = hooks_root.get(event_name)
        if not isinstance(groups, list):
            groups = []

        found_exact = False
        cleaned_groups = []
        for grp in groups:
            if not isinstance(grp, dict):
                cleaned_groups.append(grp)
                continue
            grp_hooks = grp.get("hooks")
            if not isinstance(grp_hooks, list):
                cleaned_groups.append(grp)
                continue
            new_hooks = []
            for h in grp_hooks:
                if is_our_hook(h):
                    if h == desired_hook and grp.get("matcher", "") == matcher:
                        found_exact = True
                        new_hooks.append(h)
                    continue
                new_hooks.append(h)
            if new_hooks:
                grp_copy = dict(grp)
                grp_copy["hooks"] = new_hooks
                cleaned_groups.append(grp_copy)

        if not found_exact:
            cleaned_groups.append({"matcher": matcher, "hooks": [desired_hook]})

        hooks_root[event_name] = cleaned_groups

    return updated


def remove_hooks(settings, harness):
    _, _, events = HARNESS_SPECS[harness]
    updated = json.loads(json.dumps(settings)) if isinstance(settings, dict) else {}
    hooks_root = updated.get("hooks")
    if not isinstance(hooks_root, dict):
        return updated

    for event_name, _mode, _matcher in events:
        groups = hooks_root.get(event_name)
        if not isinstance(groups, list):
            continue
        cleaned_groups = []
        for grp in groups:
            if not isinstance(grp, dict):
                cleaned_groups.append(grp)
                continue
            grp_hooks = grp.get("hooks")
            if not isinstance(grp_hooks, list):
                cleaned_groups.append(grp)
                continue
            kept = [h for h in grp_hooks if not is_our_hook(h)]
            if kept:
                grp_copy = dict(grp)
                grp_copy["hooks"] = kept
                cleaned_groups.append(grp_copy)
        if cleaned_groups:
            hooks_root[event_name] = cleaned_groups
        else:
            hooks_root.pop(event_name, None)

    return updated


def resolve_settings_path(home_dir, harness):
    rel_dir, filename, _ = HARNESS_SPECS[harness]
    return Path(home_dir) / rel_dir / filename


def read_json_file(path):
    if not path.exists():
        return {}, ""
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        return {}, raw
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {path}")
    return data, raw


def create_timestamped_backup(path):
    if not path.exists():
        return None
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup_path = Path(f"{path}.bak.{stamp}")
    counter = 1
    while backup_path.exists():
        backup_path = Path(f"{path}.bak.{stamp}.{counter}")
        counter += 1
    shutil.copy2(path, backup_path)
    return backup_path


def format_diff(path, old_text, new_text):
    old_lines = old_text.splitlines(keepends=True)
    new_lines = new_text.splitlines(keepends=True)
    return "".join(
        difflib.unified_diff(
            old_lines,
            new_lines,
            fromfile=f"a/{path}",
            tofile=f"b/{path}",
        )
    )


def parse_harnesses(raw_harnesses):
    items = [h.strip().lower() for h in (raw_harnesses or "").split(",") if h.strip()]
    selected = []
    for item in items:
        if item not in HARNESS_SPECS:
            raise ValueError(f"Unsupported harness: {item}")
        if item not in selected:
            selected.append(item)
    return selected or ["claude", "gemini"]


def run_install_or_uninstall(args):
    home_dir = Path(args.home).expanduser().resolve() if args.home else Path.home()
    harnesses = parse_harnesses(args.harness)
    if args.uninstall:
        hook_target, engine = resolve_hook_script(), "python"
    else:
        hook_target, engine = resolve_hook_target(getattr(args, "engine", "auto"))
    results = []

    for harness in harnesses:
        settings_path = resolve_settings_path(home_dir, harness)
        if args.uninstall and not settings_path.exists():
            results.append({"harness": harness, "path": str(settings_path), "changed": False, "backup": None})
            continue

        current, old_raw = read_json_file(settings_path)
        if args.uninstall:
            next_data = remove_hooks(current, harness)
        else:
            next_data = merge_hooks(current, harness, hook_target, engine=engine)

        new_raw = json.dumps(next_data, indent=2, ensure_ascii=False) + "\n"
        changed = current != next_data

        if args.dry_run:
            diff_text = format_diff(settings_path, old_raw, new_raw) if changed else ""
            if diff_text:
                print(diff_text, end="")
            results.append({"harness": harness, "path": str(settings_path), "changed": changed, "dryRun": True})
            continue

        backup_path = None
        if changed:
            settings_path.parent.mkdir(parents=True, exist_ok=True)
            backup_path = create_timestamped_backup(settings_path)
            settings_path.write_text(new_raw, encoding="utf-8")

        results.append(
            {
                "harness": harness,
                "path": str(settings_path),
                "changed": changed,
                "backup": str(backup_path) if backup_path else None,
            }
        )

    if args.json:
        print(json.dumps({"results": results}, indent=2, ensure_ascii=False))
    elif not args.dry_run:
        verb = "Uninstalled" if args.uninstall else "Installed"
        for item in results:
            status = "updated" if item["changed"] else "unchanged"
            print(f"{verb} {item['harness']}: {item['path']} ({status})")
    return 0


def resolve_db_path(home_dir):
    env_db = os.environ.get("AGENT_BOARD_DB", "").strip()
    if env_db:
        return Path(env_db)
    native_home = os.environ.get("NATIVE_CONTROL_HOME", "").strip()
    base = Path(native_home) if native_home else Path(home_dir)
    return base / ".9router" / "agent-board.db"


def check_server(port):
    url = f"http://127.0.0.1:{port}/api/native-agents"
    req = urllib.request.Request(url, headers={"Origin": f"http://127.0.0.1:{port}"}, method="GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=1.5) as resp:
            return {"ok": resp.status < 500, "status": resp.status, "url": url}
    except urllib.error.HTTPError as err:
        return {"ok": err.code in (200, 401, 403), "status": err.code, "url": url}
    except Exception as err:
        return {"ok": False, "error": str(err), "url": url}


def run_doctor(args):
    home_dir = Path(args.home).expanduser().resolve() if args.home else Path.home()
    harnesses = parse_harnesses(args.harness)
    hook_script = Path(resolve_hook_script())
    port = os.environ.get("NINEROUTER_PORT") or os.environ.get("PORT") or "20128"
    db_path = resolve_db_path(home_dir)

    harness_checks = {}
    for harness in harnesses:
        settings_path = resolve_settings_path(home_dir, harness)
        _, _, events = HARNESS_SPECS[harness]
        installed_events = []
        missing_events = []
        if settings_path.exists():
            try:
                data, _ = read_json_file(settings_path)
                hooks_root = data.get("hooks") if isinstance(data.get("hooks"), dict) else {}
                for event_name, _mode, _matcher in events:
                    groups = hooks_root.get(event_name)
                    has_hook = isinstance(groups, list) and any(
                        isinstance(g, dict)
                        and isinstance(g.get("hooks"), list)
                        and any(is_our_hook(h) for h in g["hooks"])
                        for g in groups
                    )
                    if has_hook:
                        installed_events.append(event_name)
                    else:
                        missing_events.append(event_name)
            except Exception as err:
                missing_events = [e[0] for e in events]
                harness_checks[harness] = {"ok": False, "path": str(settings_path), "error": str(err)}
                continue
        else:
            missing_events = [e[0] for e in events]

        harness_checks[harness] = {
            "ok": len(missing_events) == 0,
            "path": str(settings_path),
            "installedEvents": installed_events,
            "missingEvents": missing_events,
        }

    db_ok = False
    db_error = None
    if db_path.exists():
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            conn.execute("SELECT 1").fetchone()
            conn.close()
            db_ok = True
        except Exception as err:
            db_error = str(err)
    else:
        db_error = "database file not found"

    server_check = check_server(port)
    report = {
        "hookScript": {"ok": hook_script.exists(), "path": str(hook_script)},
        "harnesses": harness_checks,
        "server": server_check,
        "database": {"ok": db_ok, "path": str(db_path), **({"error": db_error} if db_error else {})},
    }

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(f"Hook script: {'OK' if report['hookScript']['ok'] else 'MISSING'} ({hook_script})")
        for h, info in harness_checks.items():
            state = "OK" if info["ok"] else f"MISSING {info.get('missingEvents', [])}"
            print(f"Harness {h}: {state} ({info['path']})")
        print(f"Server: {'OK' if server_check['ok'] else 'UNREACHABLE'} ({server_check['url']})")
        print(f"Database: {'OK' if db_ok else db_error} ({db_path})")

    all_ok = (
        report["hookScript"]["ok"]
        and all(v["ok"] for v in harness_checks.values())
        and server_check["ok"]
        and db_ok
    )
    return 0 if all_ok else 1


def build_parser():
    parser = argparse.ArgumentParser(prog="agent-board-install.py", description="9Router Agent Board hook installer")
    parser.add_argument("action", nargs="?", default="install", choices=("install", "doctor"), help="Action to run")
    parser.add_argument("--harness", default="claude,gemini", help="Comma-separated harnesses (claude,gemini)")
    parser.add_argument("--home", help="Override home directory")
    parser.add_argument("--dry-run", action="store_true", help="Print unified diff without modifying files")
    parser.add_argument("--uninstall", action="store_true", help="Remove 9Router Agent Board hooks")
    parser.add_argument("--engine", default="auto", choices=("auto", "rust", "python"), help="Hook engine")
    parser.add_argument("--json", action="store_true", help="Output JSON report")
    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    if args.action == "doctor":
        return run_doctor(args)
    return run_install_or_uninstall(args)


if __name__ == "__main__":
    sys.exit(main())
