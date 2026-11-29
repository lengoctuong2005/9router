#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shlex
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

MAX_HASH_BYTES = 5 * 1024 * 1024
TOTAL_BUDGET_SEC = 0.38
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


SHELL_NAMES = {"sh", "bash", "dash", "zsh", "fish"}


def agent_pid():
    pid = os.getppid()
    for _ in range(2):
        try:
            stat = Path(f"/proc/{pid}/stat").read_text()
            name = stat[stat.index("(") + 1:stat.rindex(")")]
            parent = int(stat[stat.rindex(")") + 2:].split()[1])
        except (OSError, ValueError, IndexError):
            return pid
        if name not in SHELL_NAMES or parent <= 1:
            return pid
        pid = parent
    return pid


def get_port():
    raw = os.environ.get("NINEROUTER_PORT") or os.environ.get("PORT") or "20128"
    raw = raw.strip()
    return raw if raw.isdigit() else "20128"


def find_project_root(cwd):
    if not cwd:
        return ""
    try:
        cur = Path(cwd).resolve()
    except OSError:
        return cwd
    for parent in (cur, *cur.parents):
        if (parent / ".git").exists():
            return str(parent)
    return str(cur)


def read_stdin_json(deadline):
    remaining = max(0.02, min(0.12, deadline - time.monotonic()))
    try:
        ready, _, _ = select.select([sys.stdin], [], [], remaining)
        if not ready:
            return {}
        raw = sys.stdin.read()
        if not raw or not raw.strip():
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def post_api(payload, port, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0.02:
        return None
    url = f"http://127.0.0.1:{port}/api/native-agents"
    headers = {
        "Content-Type": "application/json",
        "Origin": f"http://127.0.0.1:{port}",
    }
    api_key = os.environ.get("NINEROUTER_API_KEY", "").strip()
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with OPENER.open(req, timeout=min(0.35, remaining)) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw.strip() else {}
    except (OSError, ValueError):
        return None


def parse_shell_targets(command, cwd):
    if not isinstance(command, str) or not command.strip():
        return [], None
    try:
        tokens = shlex.split(command)
    except ValueError:
        tokens = command.split()
    segments = []
    current = []
    for tok in tokens:
        if tok in ("&&", "||", ";", "|"):
            if current:
                segments.append(current)
                current = []
        else:
            current.append(tok)
    if current:
        segments.append(current)

    targets = []
    detected_op = None
    for seg in segments:
        if not seg:
            continue
        for idx, tok in enumerate(seg):
            if tok in (">", "1>", ">|", "&>") and idx + 1 < len(seg):
                redir_target = seg[idx + 1]
                if redir_target != "/dev/null" and not redir_target.startswith("&"):
                    detected_op = detected_op or "write"
                    targets.append(redir_target)
        cmd = Path(seg[0]).name
        args = seg[1:]
        if cmd in ("rm", "rmdir"):
            detected_op = "bash_rm"
            for arg in args:
                if not arg.startswith("-"):
                    targets.append(arg)
        elif cmd == "mv":
            detected_op = detected_op or "move"
            non_flags = [a for a in args if not a.startswith("-")]
            if len(non_flags) >= 2:
                targets.extend(non_flags)
        elif cmd == "cp":
            non_flags = [a for a in args if not a.startswith("-")]
            if len(non_flags) >= 2:
                detected_op = detected_op or "write"
                targets.append(non_flags[-1])
        elif cmd == "truncate":
            detected_op = detected_op or "delete"
            non_flags = [a for a in args if not a.startswith("-")]
            targets.extend(non_flags)
        elif cmd == "find" and "-delete" in args:
            detected_op = detected_op or "delete"
            root_args = []
            for a in args:
                if a.startswith("-") or a in ("(", "!"):
                    break
                root_args.append(a)
            targets.extend(root_args if root_args else ([cwd] if cwd else ["."]))
        elif cmd in ("npm", "pnpm", "yarn") and any(a == "clean" or a.startswith("clean:") for a in args[:2]):
            detected_op = detected_op or "delete"
            targets.append(cwd if cwd else ".")
        elif cmd == "git" and args:
            sub = args[0]
            rest = args[1:]
            if sub == "clean":
                detected_op = detected_op or "delete"
                non_flags = [a for a in rest if not a.startswith("-")]
                targets.extend(non_flags if non_flags else ([cwd] if cwd else ["."]))
            elif sub == "checkout":
                detected_op = detected_op or "delete"
                if "--" in rest:
                    idx = rest.index("--")
                    targets.extend([a for a in rest[idx + 1 :] if a])
                else:
                    targets.append(cwd if cwd else ".")
            elif sub in ("switch", "restore", "rebase"):
                detected_op = detected_op or "delete"
                non_flags = [a for a in rest if not a.startswith("-")]
                targets.extend(non_flags if sub == "restore" and non_flags else ([cwd] if cwd else ["."]))
            elif sub == "stash" and rest and rest[0] in ("drop", "clear"):
                detected_op = detected_op or "delete"
                targets.append(cwd if cwd else ".")
            elif sub == "reset" and "--hard" in rest:
                detected_op = detected_op or "delete"
                targets.append(cwd if cwd else ".")
        elif (cmd in ("python", "python3") or cmd.startswith("python3.")) and "-c" in args:
            c_idx = args.index("-c")
            code = args[c_idx + 1] if c_idx + 1 < len(args) else ""
            if re.search(r"\b(remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync)\b", code):
                is_delete = bool(re.search(r"\b(remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync)\b", code))
                detected_op = "delete" if is_delete else (detected_op or "write")
                inline_paths = re.findall(
                    r"""(?:remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync)\s*\(\s*['"]([^'"]+)['"]""",
                    code,
                )
                targets.extend(inline_paths if inline_paths else ([cwd] if cwd else ["."]))
        elif cmd == "node" and ("-e" in args or "--eval" in args):
            e_idx = args.index("-e") if "-e" in args else args.index("--eval")
            code = args[e_idx + 1] if e_idx + 1 < len(args) else ""
            if re.search(r"\b(remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync)\b", code):
                is_delete = bool(re.search(r"\b(remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync)\b", code))
                detected_op = "delete" if is_delete else (detected_op or "write")
                inline_paths = re.findall(
                    r"""(?:remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync)\s*\(\s*['"]([^'"]+)['"]""",
                    code,
                )
                targets.extend(inline_paths if inline_paths else ([cwd] if cwd else ["."]))
    return list(dict.fromkeys(targets)), detected_op


def extract_shell_command(payload):
    tool_name = str(payload.get("tool_name") or "").strip()
    if tool_name not in ("Bash", "run_shell_command"):
        return ""
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        tool_input = payload.get("args")
    if not isinstance(tool_input, dict):
        return ""
    cmd = tool_input.get("command")
    return cmd.strip() if isinstance(cmd, str) else ""


def extract_tool_targets(payload):
    tool_name = str(payload.get("tool_name") or "").strip()
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        tool_input = payload.get("args")
    if not isinstance(tool_input, dict):
        tool_input = {}
    cwd = str(payload.get("cwd") or "").strip()

    if tool_name in ("Edit", "MultiEdit", "replace", "edit_file", "ApplyPatch", "apply_patch"):
        paths = []
        for key in ("file_path", "path"):
            val = tool_input.get(key)
            if isinstance(val, str) and val.strip():
                paths.append(val.strip())
                break
        edits = tool_input.get("edits")
        if isinstance(edits, list):
            for item in edits:
                if isinstance(item, dict):
                    val = item.get("file_path") or item.get("path")
                    if isinstance(val, str) and val.strip():
                        paths.append(val.strip())
        return list(dict.fromkeys(paths)), "edit", tool_name

    if tool_name in ("Write", "write_file", "Create", "create_file"):
        val = tool_input.get("file_path") or tool_input.get("path")
        if isinstance(val, str) and val.strip():
            return [val.strip()], "write", tool_name
        return [], None, tool_name

    if tool_name in ("Delete", "delete_file", "remove_file"):
        val = tool_input.get("file_path") or tool_input.get("path")
        if isinstance(val, str) and val.strip():
            return [val.strip()], "delete", tool_name
        return [], None, tool_name

    if tool_name == "NotebookEdit":
        val = tool_input.get("notebook_path") or tool_input.get("file_path") or tool_input.get("path")
        if isinstance(val, str) and val.strip():
            return [val.strip()], "edit", tool_name
        return [], None, tool_name

    if tool_name in ("Bash", "run_shell_command"):
        command = tool_input.get("command") or ""
        targets, op = parse_shell_targets(command, cwd)
        return targets, op, tool_name

    if tool_name in ("WebFetch", "web_fetch", "WebSearch", "google_web_search") or tool_name.startswith(
        ("mcp__fetch__", "mcp__exa__", "mcp__tavily__")
    ):
        return [str(tool_input.get("url") or tool_input.get("query") or tool_name)], "read", tool_name

    return [], None, tool_name


def compute_sha256(raw_path, cwd):
    if not raw_path:
        return None
    p = Path(raw_path)
    if not p.is_absolute() and cwd:
        p = Path(cwd) / p
    try:
        if not p.is_file():
            return None
        if p.stat().st_size > MAX_HASH_BYTES:
            return None
        h = hashlib.sha256()
        with p.open("rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def format_other_agents(agents, current_session_id):
    if not isinstance(agents, list):
        return ""
    lines = []
    for item in agents:
        if not isinstance(item, dict):
            continue
        sid = str(item.get("session_id") or item.get("sessionId") or "").strip()
        if not sid or sid == current_session_id:
            continue
        status = str(item.get("status") or "active")
        if status in ("done", "stale"):
            continue
        harness = str(item.get("harness") or "other")
        task = str(item.get("task") or "").strip()[:80]
        entry = f"- {sid} ({harness}, {status})"
        if task:
            entry += f": {task}"
        lines.append(entry)
    if not lines:
        return ""
    text = "Active agents in project:\n" + "\n".join(lines)
    return text[:1100]


def format_conflicts(conflicts):
    if not isinstance(conflicts, list) or not conflicts:
        return ""
    lines = []
    for item in conflicts[:5]:
        if not isinstance(item, dict):
            continue
        path = item.get("path") or ""
        other = item.get("otherSessionId") or "other"
        harness = item.get("otherHarness") or "agent"
        reason = item.get("reason") or "conflict"
        task = str(item.get("otherTask") or "").strip()[:60]
        detail = f"{path} ({reason} by {other}/{harness}"
        if task:
            detail += f": {task}"
        detail += ")"
        lines.append(detail)
    return "; ".join(lines)


def emit_additional_context(event_name, text):
    if not text or not text.strip():
        return
    out = {
        "hookSpecificOutput": {
            "hookEventName": event_name,
            "additionalContext": text.strip()[:9000],
        }
    }
    print(json.dumps(out, ensure_ascii=False))


def handle_session_start(payload, harness, session_id, cwd, project_root, port, deadline):
    task = (
        os.environ.get("AGENT_BOARD_TASK")
        or os.environ.get("NINEROUTER_TASK")
        or ""
    ).strip()[:500]
    req = {
        "action": "agent.register",
        "sessionId": session_id,
        "harness": harness,
        "cwd": cwd[:512],
        "projectRoot": project_root[:512],
        "task": task,
        "status": "active",
        "pid": agent_pid(),
    }
    model = payload.get("model")
    if isinstance(model, str) and model.strip():
        req["model"] = model.strip()[:128]
    res = post_api(req, port, deadline)
    if isinstance(res, dict):
        agents = res.get("otherAgents") or res.get("activeAgents") or res.get("agents")
        summary = format_other_agents(agents, session_id)
        if summary:
            emit_additional_context("SessionStart", summary)


def handle_user_prompt(payload, harness, session_id, cwd, project_root, port, deadline):
    prompt = str(payload.get("prompt") or payload.get("user_prompt") or "").strip()
    if prompt.startswith("<"):
        prompt = ""
    hb = post_api(
        {
            "action": "agent.heartbeat",
            "sessionId": session_id,
            "status": "active",
            "cwd": cwd[:512],
            "projectRoot": project_root[:512],
            "pid": agent_pid(),
        },
        port,
        deadline,
    )
    if hb is None or (isinstance(hb, dict) and not hb.get("session_id") and not hb.get("sessionId")):
        post_api(
            {
                "action": "agent.register",
                "sessionId": session_id,
                "harness": harness,
                "cwd": cwd[:512],
                "projectRoot": project_root[:512],
                "task": prompt[:200],
                "status": "active",
                "pid": agent_pid(),
            },
            port,
            deadline,
        )
    elif isinstance(hb, dict) and not str(hb.get("task") or "").strip() and prompt:
        post_api(
            {
                "action": "agent.heartbeat",
                "sessionId": session_id,
                "task": prompt[:200],
            },
            port,
            deadline,
        )

    parts = []
    room_res = post_api(
        {
            "action": "room.read",
            "sessionId": session_id,
            "projectRoot": project_root[:512],
            "cwd": cwd[:512],
            "maxTokens": 600,
            "markAsRead": True,
        },
        port,
        deadline,
    )
    if isinstance(room_res, dict):
        room_text = str(room_res.get("text") or "").strip()
        if room_text:
            parts.append(room_text)
        conflict_text = format_conflicts(room_res.get("conflicts"))
        if conflict_text:
            parts.append(f"Agent Board conflicts: {conflict_text}")

    if isinstance(hb, dict) and hb.get("conflicts"):
        conflict_text = format_conflicts(hb.get("conflicts"))
        if conflict_text:
            parts.append(f"Agent Board conflicts: {conflict_text}")

    if parts:
        event_name = "BeforeAgent" if harness == "gemini" else "UserPromptSubmit"
        emit_additional_context(event_name, "\n\n".join(parts))


def emit_deny(harness, reason):
    if harness == "gemini":
        print(json.dumps({"decision": "deny", "reason": reason}, ensure_ascii=False))
    else:
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": reason,
                    }
                },
                ensure_ascii=False,
            )
        )


def handle_pre_tool(payload, harness, session_id, cwd, project_root, port, deadline):
    paths, op, _tool_name = extract_tool_targets(payload)
    command = extract_shell_command(payload)
    if not paths and not op and not command:
        return

    override = os.environ.get("NINEROUTER_OVERRIDE", "").strip() == "1"
    tool_input = (
        payload.get("tool_input")
        if isinstance(payload.get("tool_input"), dict)
        else (payload.get("args") if isinstance(payload.get("args"), dict) else {})
    )
    challenge_id = str(
        tool_input.get("challengeId") or os.environ.get("NINEROUTER_2FA_CHALLENGE_ID") or ""
    ).strip()
    approval_token = str(
        tool_input.get("approvalToken") or os.environ.get("NINEROUTER_2FA_TOKEN") or ""
    ).strip()
    check_req = {
        "action": "conflict.check",
        "sessionId": session_id,
        "paths": paths[:50],
        "op": op if op in ("edit", "write", "create", "delete", "move", "bash_rm") else "edit",
        "cwd": cwd[:512],
        "projectRoot": project_root[:512],
    }
    if command:
        check_req["command"] = command[:16384]
    if challenge_id and approval_token:
        check_req["challengeId"] = challenge_id[:256]
        check_req["approvalToken"] = approval_token[:256]

    try:
        res = post_api(check_req, port, deadline)
    except Exception:
        res = None

    if res is None:
        if (
            op in ("delete", "move", "bash_rm")
            and os.environ.get("NINEROUTER_FAILSAFE", "").strip() == "fail-closed-on-delete-only"
            and not override
        ):
            emit_deny(harness, "Agent Board failsafe: server unreachable during delete operation")
        return

    policy = "warn"
    conflicts = []
    overridden = override
    if isinstance(res, dict):
        shell_guard = res.get("shellGuard")
        blocked_items = (
            [item for item in shell_guard if isinstance(item, dict) and item.get("verdict") == "block"]
            if isinstance(shell_guard, list)
            else []
        )
        taint_blocked = bool(res.get("taintBlocked")) or bool(blocked_items)
        if taint_blocked:
            reason = str(res.get("taintBlockReason") or "").strip()
            if not reason:
                reason = "; ".join(
                    str(item.get("reason") or "").strip()
                    for item in blocked_items
                    if item.get("reason")
                )
            emit_deny(harness, f"9Router Taint Guard blocked command: {reason or 'tainted session'}")
            return
        policy = str(res.get("policy") or res.get("conflict_policy") or "warn").lower()
        overridden = overridden or bool(res.get("overridden"))
        raw_conflicts = res.get("conflicts")
        if isinstance(raw_conflicts, list):
            conflicts = raw_conflicts
    elif isinstance(res, list):
        conflicts = res
        for item in conflicts:
            if isinstance(item, dict) and item.get("policy"):
                policy = str(item.get("policy")).lower()
                break

    if conflicts and policy == "block" and not overridden:
        reason = f"Agent Board blocked {op or 'tool'}: {format_conflicts(conflicts)}"
        emit_deny(harness, reason)
        return

    should_warn_or_override = bool(conflicts) and (policy == "warn" or overridden or (isinstance(res, dict) and bool(res.get("warned"))))
    if should_warn_or_override and op in ("delete", "move", "bash_rm"):
        backup_paths = list(paths)
        if not backup_paths:
            backup_paths = [c.get("path") for c in conflicts if isinstance(c, dict) and c.get("path")]
        if backup_paths:
            post_api(
                {
                    "action": "shadow.backup",
                    "sessionId": session_id,
                    "paths": backup_paths[:50],
                    "cwd": cwd[:512],
                    "projectRoot": project_root[:512],
                },
                port,
                deadline,
            )

    if op in ("edit", "write", "create") and paths:
        post_api(
            {
                "action": "claim.add",
                "sessionId": session_id,
                "paths": paths[:50],
                "kind": "editing",
                "cwd": cwd[:512],
                "projectRoot": project_root[:512],
            },
            port,
            deadline,
        )

    if should_warn_or_override:
        prefix = "Agent Board conflict override" if overridden else "Agent Board conflict warning"
        warn_text = f"{prefix}: {format_conflicts(conflicts)}"
        event_name = "BeforeTool" if harness == "gemini" else "PreToolUse"
        print(
            json.dumps(
                {
                    "systemMessage": warn_text,
                    "hookSpecificOutput": {
                        "hookEventName": event_name,
                        "additionalContext": warn_text,
                    },
                },
                ensure_ascii=False,
            )
        )


def handle_post_tool(payload, _harness, session_id, cwd, project_root, port, deadline):
    paths, op, tool_name = extract_tool_targets(payload)
    if not paths or not op:
        return
    for raw_path in paths[:10]:
        if deadline - time.monotonic() <= 0.02:
            break
        req = {
            "action": "event.record",
            "sessionId": session_id,
            "path": raw_path[:1024],
            "op": op,
            "tool": tool_name[:64],
            "cwd": cwd[:512],
            "projectRoot": project_root[:512],
        }
        sha_after = compute_sha256(raw_path, cwd)
        if sha_after:
            req["shaAfter"] = sha_after
        post_api(req, port, deadline)


def handle_stop(_payload, _harness, session_id, cwd, project_root, port, deadline):
    post_api(
        {
            "action": "agent.heartbeat",
            "sessionId": session_id,
            "status": "idle",
            "cwd": cwd[:512],
            "projectRoot": project_root[:512],
            "pid": agent_pid(),
        },
        port,
        deadline,
    )


def handle_session_end(_payload, _harness, session_id, _cwd, _project_root, port, deadline):
    post_api(
        {
            "action": "agent.end",
            "sessionId": session_id,
            "status": "done",
        },
        port,
        deadline,
    )


def main():
    parser = argparse.ArgumentParser(description="9Router Agent Board hook client")
    parser.add_argument(
        "mode",
        choices=("session_start", "user_prompt", "pre_tool", "post_tool", "stop", "session_end"),
        help="Hook lifecycle mode",
    )
    parser.add_argument(
        "--harness",
        default="claude",
        help="Agent harness name",
    )
    args = parser.parse_args()

    deadline = time.monotonic() + TOTAL_BUDGET_SEC
    payload = read_stdin_json(deadline)
    harness = (args.harness or "claude").strip().lower()
    if harness not in ("claude", "claude-3p", "gemini", "antigravity", "hermes", "opencode", "codex", "other"):
        harness = "other"

    cwd = str(payload.get("cwd") or os.getcwd() or "").strip()
    project_root = find_project_root(cwd)
    session_id = str(
        payload.get("session_id")
        or os.environ.get("AGENT_BOARD_SESSION_ID")
        or os.environ.get("CLAUDE_SESSION_ID")
        or os.environ.get("GEMINI_SESSION_ID")
        or f"{harness}-{agent_pid()}"
    ).strip()[:128]
    port = get_port()

    handlers = {
        "session_start": handle_session_start,
        "user_prompt": handle_user_prompt,
        "pre_tool": handle_pre_tool,
        "post_tool": handle_post_tool,
        "stop": handle_stop,
        "session_end": handle_session_end,
    }
    handlers[args.mode](payload, harness, session_id, cwd, project_root, port, deadline)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
