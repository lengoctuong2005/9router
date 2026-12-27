import fs from "node:fs";
import path from "node:path";
import { hashShellCommand, verifyDestructiveChallenge } from "@/lib/security/taintGuard.js";

const SEGMENT_SEPARATORS = new Set(["&&", "||", ";", "|", "&", "(", ")", "{", "}", "\n"]);
const OVERWRITE_REDIRECTS = new Set([">", "1>", ">|", "&>"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-T", "-U"]);
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "--kill-after", "-s", "--signal"]);
const NICE_VALUE_FLAGS = new Set(["-n", "--adjustment"]);
const IONICE_VALUE_FLAGS = new Set(["-c", "--class", "-n", "--classdata", "-p", "-P", "-u"]);
const STDBUF_VALUE_FLAGS = new Set(["-i", "--input", "-o", "--output", "-e", "--error"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);
const SCRIPT_INTERPRETERS = new Set(["python", "python3", "node", "bun", "deno", "perl", "ruby"]);
const INLINE_DESTRUCTIVE_RE = /\b(remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync|truncate|truncateSync|system|exec|spawn)\b/;
const INLINE_NETWORK_RE = /\b(urllib|requests|http\.client|fetch|axios|net\.connect|dgram|WebSocket|socket\.(?:connect|socket)|http\.(?:get|request)|https\.(?:get|request)|Net::HTTP|LWP|IO::Socket)\b|require\s*\(\s*['"](?:https?|net|tls|dgram)['"]\s*\)/;
const NETWORK_EXFIL_CMDS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "telnet",
]);
const INLINE_PATH_ARG_RE = /(?:remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync|truncate|truncateSync|open)\s*\(\s*['"]([^'"]+)['"]/g;
const PROTECTED_DIR_SEGMENTS = new Set(["tests", "test", "__tests__"]);
const PROTECTED_FILENAME_RE = /^(?:invariants\.md|.+\.(?:test|spec)\.[^/]+)$/i;
const READONLY_LOCK_REASON = "Read-only test/invariant lock blocks test mutation";
const INLINE_MUTATION_RE =
  /\b(?:remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|rm|writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|truncate|truncateSync|rename|renameSync|replace|copyFile|copyFileSync|copyfile|copy2|chmod|chmodSync|chown|chownSync|mkdir|mkdirSync|makedirs|write_text|write_bytes|writelines|system|exec|spawn)\b|\.write\s*\(|open\s*\(\s*[^,)]+,\s*(?:mode\s*=\s*)?['"](?:[wax][bt+]?|r\+)/;
const INLINE_QUOTED_LIT_RE = /['"`]([^'"`\n]+)['"`]/g;

export function tokenizeShell(command) {
  if (typeof command !== "string" || !command.trim()) return [];
  const tokens = [];
  let i = 0;
  const len = command.length;

  while (i < len) {
    const ch = command[i];
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ type: "op", value: "\n", quoted: false });
      i += 1;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      tokens.push({ type: "op", value: "&&", quoted: false });
      i += 2;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      tokens.push({ type: "op", value: "||", quoted: false });
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      tokens.push({ type: "op", value: ch, quoted: false });
      i += 1;
      continue;
    }
    if (ch === ">" && command[i + 1] === ">") {
      tokens.push({ type: "redir", value: ">>", quoted: false });
      i += 2;
      continue;
    }
    if (ch === ">" && command[i + 1] === "|") {
      tokens.push({ type: "redir", value: ">|", quoted: false });
      i += 2;
      continue;
    }
    if ((ch === "1" || ch === "2" || ch === "&") && command[i + 1] === ">") {
      if (command[i + 2] === ">") {
        tokens.push({ type: "redir", value: `${ch}>>`, quoted: false });
        i += 3;
      } else {
        tokens.push({ type: "redir", value: `${ch}>`, quoted: false });
        i += 2;
      }
      continue;
    }
    if (ch === ">") {
      tokens.push({ type: "redir", value: ">", quoted: false });
      i += 1;
      continue;
    }

    let word = "";
    let quoted = false;
    while (i < len) {
      const c = command[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&" || c === ">" || c === "(" || c === ")" || c === "{" || c === "}") {
        break;
      }
      if ((c === "1" || c === "2") && command[i + 1] === ">" && word === "") {
        break;
      }
      if (c === "'") {
        quoted = true;
        i += 1;
        while (i < len && command[i] !== "'") {
          word += command[i];
          i += 1;
        }
        if (i < len && command[i] === "'") i += 1;
        continue;
      }
      if (c === "\"") {
        quoted = true;
        i += 1;
        while (i < len && command[i] !== "\"") {
          if (command[i] === "\\" && i + 1 < len) {
            const next = command[i + 1];
            if (next === "\"" || next === "\\" || next === "$" || next === "`") {
              word += next;
              i += 2;
              continue;
            }
          }
          word += command[i];
          i += 1;
        }
        if (i < len && command[i] === "\"") i += 1;
        continue;
      }
      if (c === "\\" && i + 1 < len) {
        word += command[i + 1];
        i += 2;
        continue;
      }
      word += c;
      i += 1;
    }

    if (word.length > 0 || quoted) {
      tokens.push({ type: "word", value: word, quoted });
    }
  }

  return tokens;
}

export function splitShellSegments(tokens) {
  const segments = [];
  let current = [];
  for (const tok of tokens) {
    if (tok.type === "op" && SEGMENT_SEPARATORS.has(tok.value)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function stripLeadingWrappers(words) {
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx];
    if (!w.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.value)) {
      idx += 1;
      continue;
    }
    if (
      !w.quoted &&
      (w.value === "sudo" ||
        w.value === "env" ||
        w.value === "command" ||
        w.value === "xargs" ||
        w.value === "timeout" ||
        w.value === "nohup" ||
        w.value === "nice" ||
        w.value === "ionice" ||
        w.value === "stdbuf" ||
        w.value === "time" ||
        w.value === "setsid")
    ) {
      const wrapper = w.value;
      idx += 1;
      const valueFlags =
        wrapper === "sudo"
          ? SUDO_VALUE_FLAGS
          : wrapper === "env"
            ? ENV_VALUE_FLAGS
            : wrapper === "timeout"
              ? TIMEOUT_VALUE_FLAGS
              : wrapper === "nice"
                ? NICE_VALUE_FLAGS
                : wrapper === "ionice"
                  ? IONICE_VALUE_FLAGS
                  : wrapper === "stdbuf"
                    ? STDBUF_VALUE_FLAGS
                    : new Set();
      while (idx < words.length && words[idx].value.startsWith("-")) {
        const flagVal = words[idx].value;
        idx += 1;
        if (valueFlags.has(flagVal) && idx < words.length) {
          idx += 1;
        }
      }
      if (wrapper === "timeout" && idx < words.length && /^\d+(?:\.\d+)?[smhd]?$/.test(words[idx].value)) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return words.slice(idx);
}

function extractPositionalArgs(args, valueFlags = new Set()) {
  const out = [];
  let stopFlags = false;
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i].value;
    if (!stopFlags && val === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && val.startsWith("-") && val.length > 1) {
      if (valueFlags.has(val) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    out.push(val);
  }
  return out;
}

function resolveMaybePath(rawPath, cwd) {
  if (!cwd) return rawPath;
  return path.resolve(cwd, rawPath);
}

function extractInlineScriptPaths(code) {
  const paths = [];
  INLINE_PATH_ARG_RE.lastIndex = 0;
  let match;
  while ((match = INLINE_PATH_ARG_RE.exec(code)) !== null) {
    if (match[1]) paths.push(match[1]);
  }
  return [...new Set(paths)];
}

function classifyGitSegment(args) {
  if (args.length === 0) return [];
  const sub = args[0].value;
  const rest = args.slice(1).map((t) => t.value);

  if (sub === "checkout") {
    const dashDashIdx = rest.indexOf("--");
    if (dashDashIdx >= 0) {
      const targetPaths = rest.slice(dashDashIdx + 1).filter(Boolean);
      return [{
        op: "git_checkout_files",
        paths: targetPaths,
        worktreeLevel: targetPaths.length === 0 || targetPaths.includes("."),
        reason: "git checkout -- discards working tree file changes",
      }];
    }
    const hasForce = rest.includes("-f") || rest.includes("--force");
    const isNewBranchOnly = (rest.includes("-b") || rest.includes("-B") || rest.includes("--orphan")) && !hasForce;
    if (!isNewBranchOnly) {
      return [{
        op: "git_checkout",
        paths: [],
        worktreeLevel: true,
        reason: hasForce ? "git checkout -f discards uncommitted changes" : "git checkout switches branch across worktree",
      }];
    }
    return [];
  }

  if (sub === "switch") {
    const hasForce = rest.includes("-f") || rest.includes("--force");
    return [{
      op: "git_switch",
      paths: [],
      worktreeLevel: true,
      reason: hasForce ? "git switch -f discards changes and switches branch" : "git switch changes active branch across worktree",
    }];
  }

  if (sub === "restore") {
    const hasWorktree = rest.includes("--worktree") || rest.includes("-W");
    const targetPaths = rest.filter((a) => !a.startsWith("-"));
    const isWholeWorktree = hasWorktree || targetPaths.length === 0 || targetPaths.includes(".");
    return [{
      op: "git_restore",
      paths: targetPaths,
      worktreeLevel: isWholeWorktree,
      reason: "git restore discards working tree changes",
    }];
  }

  if (sub === "stash") {
    const stashOp = rest[0];
    if (stashOp === "drop" || stashOp === "clear") {
      return [{
        op: `git_stash_${stashOp}`,
        paths: [],
        worktreeLevel: true,
        reason: `git stash ${stashOp} permanently deletes stashed work`,
      }];
    }
    return [];
  }

  if (sub === "clean") {
    const hasForce = rest.some((a) => a === "--force" || (a.startsWith("-") && !a.startsWith("--") && a.includes("f")));
    if (hasForce) {
      return [{
        op: "git_clean",
        paths: [],
        worktreeLevel: true,
        reason: "git clean -f deletes untracked files across worktree",
      }];
    }
    return [];
  }

  if (sub === "reset") {
    if (rest.includes("--hard")) {
      return [{
        op: "git_reset_hard",
        paths: [],
        worktreeLevel: true,
        reason: "git reset --hard discards all uncommitted changes",
      }];
    }
    return [];
  }

  if (sub === "rebase") {
    return [{
      op: "git_rebase",
      paths: [],
      worktreeLevel: true,
      reason: "git rebase rewrites history across worktree",
    }];
  }

  return [];
}

export function classifyShellCommand(command, options = {}) {
  const tokens = tokenizeShell(command);
  if (tokens.length === 0) return [];
  const segments = splitShellSegments(tokens);
  const findings = [];
  const cwd = options.cwd ? String(options.cwd) : "";
  let hasNetworkOrExfil = false;

  for (const seg of segments) {
    const words = [];
    for (let i = 0; i < seg.length; i += 1) {
      const tok = seg[i];
      if (tok.type === "redir") {
        const target = seg[i + 1];
        if (OVERWRITE_REDIRECTS.has(tok.value) && target && target.type === "word") {
          const val = target.value;
          if (val !== "/dev/null" && !val.startsWith("&")) {
            findings.push({
              op: "redirect_overwrite",
              paths: [val],
              worktreeLevel: false,
              reason: `Shell redirect ${tok.value} overwrites ${val}`,
            });
          }
          i += 1;
        }
        continue;
      }
      if (tok.type === "word") {
        words.push(tok);
      }
    }

    const stripped = stripLeadingWrappers(words);
    if (stripped.length === 0) continue;

    const cmd = path.basename(stripped[0].value);
    const args = stripped.slice(1);

    if (NETWORK_EXFIL_CMDS.has(cmd)) {
      hasNetworkOrExfil = true;
    }

    if (cmd === "rm") {
      const paths = extractPositionalArgs(args);
      if (paths.length > 0) {
        findings.push({
          op: "rm",
          paths,
          worktreeLevel: false,
          reason: `rm removes ${paths.join(", ")}`,
        });
      }
      continue;
    }

    if (cmd === "rmdir") {
      const paths = extractPositionalArgs(args);
      if (paths.length > 0) {
        findings.push({
          op: "rmdir",
          paths,
          worktreeLevel: false,
          reason: `rmdir removes ${paths.join(", ")}`,
        });
      }
      continue;
    }

    if (cmd === "mv") {
      const paths = extractPositionalArgs(args, new Set(["-t", "--target-directory"]));
      if (paths.length > 0) {
        findings.push({
          op: "mv",
          paths,
          worktreeLevel: false,
          reason: `mv moves or overwrites ${paths.join(", ")}`,
        });
      }
      continue;
    }

    if (cmd === "cp") {
      const rawArgs = args.map((t) => t.value);
      const hasForce = rawArgs.some(
        (a) => a === "-f" || a === "--force" || a === "--remove-destination" || (a.startsWith("-") && !a.startsWith("--") && a.includes("f"))
      );
      const paths = extractPositionalArgs(args, new Set(["-t", "--target-directory"]));
      if (paths.length >= 2) {
        const dest = paths[paths.length - 1];
        const destExists = cwd ? fs.existsSync(resolveMaybePath(dest, cwd)) : false;
        if (hasForce || destExists) {
          findings.push({
            op: "cp_overwrite",
            paths: [dest],
            worktreeLevel: false,
            reason: `cp overwrites ${dest}`,
          });
        }
      }
      continue;
    }

    if (cmd === "truncate") {
      const paths = extractPositionalArgs(args, new Set(["-s", "--size", "-r", "--reference"]));
      if (paths.length > 0) {
        findings.push({
          op: "truncate",
          paths,
          worktreeLevel: false,
          reason: `truncate modifies ${paths.join(", ")}`,
        });
      }
      continue;
    }

    if (cmd === "find") {
      const hasDelete = args.some((t) => t.value === "-delete");
      if (hasDelete) {
        const rootPaths = [];
        for (const t of args) {
          if (t.value.startsWith("-") || t.value === "(" || t.value === "!") break;
          rootPaths.push(t.value);
        }
        findings.push({
          op: "find_delete",
          paths: rootPaths.length > 0 ? rootPaths : ["."],
          worktreeLevel: false,
          reason: "find -delete removes matching files",
        });
      }
      continue;
    }

    if (SHELL_INTERPRETERS.has(cmd)) {
      const idx = args.findIndex((t) => t.value === "-c" || t.value === "-lc" || t.value === "-ec");
      if (idx >= 0 && args[idx + 1]) {
        const nested = classifyShellCommand(args[idx + 1].value, { cwd });
        for (const f of nested) findings.push(f);
        if (NETWORK_EXFIL_CMDS.size > 0 && /\b(?:curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|ftp|telnet)\b/.test(args[idx + 1].value)) {
          hasNetworkOrExfil = true;
        }
      }
      continue;
    }

    if (SCRIPT_INTERPRETERS.has(cmd)) {
      let code = null;
      for (let idx = 0; idx < args.length; idx += 1) {
        const val = args[idx].value;
        if (val.startsWith("--eval=")) {
          code = val.slice("--eval=".length);
          break;
        }
        if ((val === "-e" || val === "-p" || val === "--eval" || val === "-c" || (cmd === "deno" && val === "eval")) && args[idx + 1]) {
          code = args[idx + 1].value;
          break;
        }
      }
      if (code) {
        if (INLINE_NETWORK_RE.test(code)) {
          hasNetworkOrExfil = true;
        }
        if (INLINE_DESTRUCTIVE_RE.test(code)) {
          const opPrefix = cmd === "python3" ? "python" : cmd;
          findings.push({
            op: `${opPrefix}_destructive`,
            paths: extractInlineScriptPaths(code),
            worktreeLevel: false,
            reason: `Inline ${cmd} script contains destructive filesystem call`,
          });
        }
      }
      continue;
    }

    if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") {
      const vals = args.map((t) => t.value);
      const isClean =
        (vals[0] === "run" && vals[1] && (vals[1] === "clean" || vals[1].startsWith("clean:"))) ||
        ((cmd === "pnpm" || cmd === "yarn") && vals[0] && (vals[0] === "clean" || vals[0].startsWith("clean:")));
      if (isClean) {
        findings.push({
          op: "pkg_clean",
          paths: [],
          worktreeLevel: false,
          reason: `${cmd} clean script may delete build or source files`,
        });
      }
      continue;
    }

    if (cmd === "git") {
      findings.push(...classifyGitSegment(args));
    }
  }

  const taintContext = options.taintContext;
  if (taintContext && typeof taintContext === "object") {
    const flags = taintContext.flags && typeof taintContext.flags === "object" ? taintContext.flags : taintContext;
    const canaryTriggered = Boolean(flags.canaryTriggered);
    const untrustedRead = Boolean(flags.untrustedRead || flags.externalWebFetch || flags.credentialExposed);
    const hasSubshell = /\$\([^)]+\)|`[^`]+`/.test(String(command || ""));
    const shouldElevate = canaryTriggered || (untrustedRead && (hasNetworkOrExfil || hasSubshell || findings.length > 0));

    if (shouldElevate) {
      const paths = findings.flatMap((finding) => finding.paths || []);
      const targets = segments.length === 1 && path.isAbsolute(cwd) && !/[$`*?\[\]{}~<>\n]/.test(command)
        && findings.length === 1 && ["rm", "rmdir", "truncate"].includes(findings[0].op)
        && paths.length === 1 && typeof paths[0] === "string" && paths[0]
        ? [resolveMaybePath(paths[0], cwd)]
        : [];
      const verified =
        options.approvalToken && options.challengeId
          ? verifyDestructiveChallenge({
              challengeId: options.challengeId,
              approvalToken: options.approvalToken,
              sessionId: options.sessionId,
              command,
              commandHash: hashShellCommand(command),
              cwd,
              requireCommandCwd: targets.length === 0,
              ...(targets.length === 1 ? { target: targets[0] } : {}),
            })
          : { valid: false };

      if (!verified.valid) {
        const taintReason = canaryTriggered
          ? "canaryTriggered"
          : flags.credentialExposed
            ? "credentialExposed"
            : flags.externalWebFetch
              ? "externalWebFetch"
              : "untrustedRead";
        if (findings.length > 0) {
          return findings.map((f) => ({
            ...f,
            verdict: "block",
            requires2fa: true,
            reason: `${f.reason} (blocked by session taint: ${taintReason})`,
          }));
        }
        findings.push({
          op: canaryTriggered ? "canary_taint_block" : "tainted_network_exfil",
          paths: [],
          worktreeLevel: false,
          verdict: "block",
          requires2fa: true,
          reason: canaryTriggered
            ? "Command blocked due to canary leak in session (2FA required)"
            : `Network or exfiltration command blocked under ${taintReason} taint (2FA required)`,
        });
      }
    }
  }

  return findings;
}

export function isProtectedTestOrInvariantPath(targetPath) {
  if (typeof targetPath !== "string") return false;
  const trimmed = targetPath.trim();
  if (!trimmed) return false;
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, "/")).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === "/") return false;
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    if (PROTECTED_DIR_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }
  const base = segments[segments.length - 1] || "";
  return PROTECTED_FILENAME_RE.test(base);
}

function extractFlagValues(args, valueFlags) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i].value;
    if (val === "--") break;
    if (valueFlags.has(val) && i + 1 < args.length) {
      out.push(args[i + 1].value);
      i += 1;
      continue;
    }
    for (const flag of valueFlags) {
      if (flag.startsWith("--") && val.startsWith(`${flag}=`)) {
        out.push(val.slice(flag.length + 1));
      }
    }
  }
  return out;
}

function findInlineScriptProtectedTarget(code, trailingArgs = []) {
  if (!code || !INLINE_MUTATION_RE.test(code)) return null;
  INLINE_QUOTED_LIT_RE.lastIndex = 0;
  let match;
  while ((match = INLINE_QUOTED_LIT_RE.exec(code)) !== null) {
    const lit = match[1];
    if (isProtectedTestOrInvariantPath(lit)) return lit;
    const nestedToken = lit.split(/\s+/).find((part) => isProtectedTestOrInvariantPath(part));
    if (nestedToken) return nestedToken;
  }
  for (const arg of trailingArgs) {
    if (isProtectedTestOrInvariantPath(arg)) return arg;
  }
  return null;
}

function findReadOnlyTestLockViolation(command) {
  const tokens = tokenizeShell(command);
  if (tokens.length === 0) return null;
  const segments = splitShellSegments(tokens);

  for (const seg of segments) {
    const words = [];
    for (let i = 0; i < seg.length; i += 1) {
      const tok = seg[i];
      if (tok.type === "redir") {
        const target = seg[i + 1];
        if (target && target.type === "word") {
          const val = target.value;
          if (val !== "/dev/null" && !val.startsWith("&") && isProtectedTestOrInvariantPath(val)) {
            return { op: "redirect_test_lock", paths: [val] };
          }
          i += 1;
        }
        continue;
      }
      if (tok.type === "word") {
        words.push(tok);
      }
    }

    const stripped = stripLeadingWrappers(words);
    if (stripped.length === 0) continue;

    const cmd = path.basename(stripped[0].value);
    const args = stripped.slice(1);
    const rawArgs = args.map((t) => t.value);

    if (cmd === "rm" || cmd === "rmdir" || cmd === "unlink" || cmd === "shred") {
      const hit = extractPositionalArgs(args).find(isProtectedTestOrInvariantPath);
      if (hit) return { op: `${cmd}_test_lock`, paths: [hit] };
      continue;
    }

    if (cmd === "mv") {
      const mvFlags = new Set(["-t", "--target-directory"]);
      const candidates = [...extractPositionalArgs(args, mvFlags), ...extractFlagValues(args, mvFlags)];
      const hit = candidates.find(isProtectedTestOrInvariantPath);
      if (hit) return { op: "mv_test_lock", paths: [hit] };
      continue;
    }

    if (cmd === "cp" || cmd === "install" || cmd === "ln") {
      const cpFlags = new Set(["-t", "--target-directory"]);
      const pos = extractPositionalArgs(args, cpFlags);
      const targets = extractFlagValues(args, cpFlags);
      const destCandidates = [...targets, ...(pos.length >= 2 ? [pos[pos.length - 1]] : [])];
      const hit = destCandidates.find(isProtectedTestOrInvariantPath);
      if (hit) return { op: `${cmd}_test_lock`, paths: [hit] };
      continue;
    }

    if (cmd === "chmod" || cmd === "chown" || cmd === "chgrp" || cmd === "tee") {
      const hit = extractPositionalArgs(args).find(isProtectedTestOrInvariantPath);
      if (hit) return { op: `${cmd}_test_lock`, paths: [hit] };
      continue;
    }

    if (cmd === "touch") {
      const touchFlags = new Set(["-d", "--date", "-r", "--reference", "-t", "--time"]);
      const hit = extractPositionalArgs(args, touchFlags).find(isProtectedTestOrInvariantPath);
      if (hit) return { op: "touch_test_lock", paths: [hit] };
      continue;
    }

    if (cmd === "truncate") {
      const truncFlags = new Set(["-s", "--size", "-r", "--reference"]);
      const hit = extractPositionalArgs(args, truncFlags).find(isProtectedTestOrInvariantPath);
      if (hit) return { op: "truncate_test_lock", paths: [hit] };
      continue;
    }

    if (cmd === "dd") {
      const ofArg = rawArgs.find((a) => a.startsWith("of=") && isProtectedTestOrInvariantPath(a.slice(3)));
      if (ofArg) return { op: "dd_test_lock", paths: [ofArg.slice(3)] };
      continue;
    }

    if (cmd === "find" && rawArgs.includes("-delete")) {
      const rootPaths = [];
      for (const t of args) {
        if (t.value.startsWith("-") || t.value === "(" || t.value === "!") break;
        rootPaths.push(t.value);
      }
      const hit = rootPaths.find(isProtectedTestOrInvariantPath);
      if (hit) return { op: "find_delete_test_lock", paths: [hit] };
      continue;
    }

    if (cmd === "sed") {
      const hasInPlace = rawArgs.some(
        (a) => a === "-i" || a.startsWith("--in-place") || (a.startsWith("-") && !a.startsWith("--") && a.includes("i"))
      );
      if (hasInPlace) {
        const sedFlags = new Set(["-e", "-f", "--expression", "--file"]);
        const hasExplicitScript = rawArgs.some(
          (a) => sedFlags.has(a) || /^-[ef].+/.test(a) || /^--(?:expression|file)=/.test(a)
        );
        const pos = extractPositionalArgs(args, sedFlags);
        const files = hasExplicitScript ? pos : pos.slice(1);
        const hit = files.find(isProtectedTestOrInvariantPath);
        if (hit) return { op: "sed_inplace_test_lock", paths: [hit] };
      }
      continue;
    }

    if (cmd === "awk" || cmd === "gawk") {
      const hasInplace = rawArgs.some((a, idx) => a === "-iinplace" || (a === "-i" && rawArgs[idx + 1] === "inplace"));
      if (hasInplace) {
        const awkFlags = new Set(["-f", "-F", "-v", "-i", "--file", "--field-separator", "--assign", "--include"]);
        const pos = extractPositionalArgs(args, awkFlags);
        const hasScriptFile = rawArgs.some((a) => a === "-f" || a === "--file" || /^-f.+/.test(a));
        const files = hasScriptFile ? pos : pos.slice(1);
        const hit = files.find(isProtectedTestOrInvariantPath);
        if (hit) return { op: "awk_inplace_test_lock", paths: [hit] };
      }
      continue;
    }

    if (cmd === "git") {
      const sub = rawArgs[0];
      const restArgs = args.slice(1);
      if (sub === "rm" || sub === "mv") {
        const hit = extractPositionalArgs(restArgs).find(isProtectedTestOrInvariantPath);
        if (hit) return { op: `git_${sub}_test_lock`, paths: [hit] };
      } else if (sub === "restore") {
        const hit = extractPositionalArgs(restArgs, new Set(["-s", "--source"])).find(isProtectedTestOrInvariantPath);
        if (hit) return { op: "git_restore_test_lock", paths: [hit] };
      } else if (sub === "checkout") {
        const dashDash = rawArgs.indexOf("--");
        if (dashDash >= 0) {
          const hit = rawArgs.slice(dashDash + 1).find(isProtectedTestOrInvariantPath);
          if (hit) return { op: "git_checkout_test_lock", paths: [hit] };
        }
      }
      continue;
    }

    if (SHELL_INTERPRETERS.has(cmd)) {
      const idx = args.findIndex((t) => t.value === "-c" || t.value === "-lc" || t.value === "-ec");
      if (idx >= 0 && args[idx + 1]) {
        const nested = findReadOnlyTestLockViolation(args[idx + 1].value);
        if (nested) return nested;
      }
      continue;
    }

    if (SCRIPT_INTERPRETERS.has(cmd)) {
      if (cmd === "perl" || cmd === "ruby") {
        const hasInPlace = rawArgs.some(
          (a) => a === "-i" || a.startsWith("--in-place") || (a.startsWith("-") && !a.startsWith("--") && a.includes("i"))
        );
        if (hasInPlace) {
          const hasExpr = rawArgs.some((a) => a === "-e" || a === "-E" || /^-[eE].+/.test(a));
          const pos = extractPositionalArgs(args, new Set(["-e", "-E"]));
          const files = hasExpr ? pos : pos.slice(1);
          const hit = files.find(isProtectedTestOrInvariantPath);
          if (hit) return { op: `${cmd}_inplace_test_lock`, paths: [hit] };
        }
      }

      let code = null;
      let codeIdx = -1;
      for (let idx = 0; idx < args.length; idx += 1) {
        const val = args[idx].value;
        if (val.startsWith("--eval=")) {
          code = val.slice("--eval=".length);
          codeIdx = idx;
          break;
        }
        if ((val === "-e" || val === "-p" || val === "--eval" || val === "-c" || (cmd === "deno" && val === "eval")) && args[idx + 1]) {
          code = args[idx + 1].value;
          codeIdx = idx + 1;
          break;
        }
      }
      if (code) {
        const trailing = rawArgs.slice(codeIdx + 1);
        const hit = findInlineScriptProtectedTarget(code, trailing);
        if (hit) return { op: `${cmd}_inline_test_lock`, paths: [hit] };
      }
    }
  }

  return null;
}

export function evaluateShellCommand(command, options = {}) {
  const findings = classifyShellCommand(command, options);
  const taintBlocked = findings.filter((f) => f && f.verdict === "block");
  if (taintBlocked.length > 0) {
    return {
      allowed: false,
      verdict: "block",
      requires2fa: taintBlocked.some((f) => Boolean(f.requires2fa)),
      reason: taintBlocked.map((f) => f.reason).join("; "),
      findings,
    };
  }

  if (options && options.readOnlyTestLock === true) {
    const lockHit = findReadOnlyTestLockViolation(command);
    if (lockHit) {
      return {
        allowed: false,
        verdict: "block",
        reason: READONLY_LOCK_REASON,
        op: lockHit.op,
        paths: lockHit.paths,
        findings: [
          ...findings,
          {
            op: lockHit.op,
            paths: lockHit.paths,
            worktreeLevel: false,
            verdict: "block",
            reason: READONLY_LOCK_REASON,
          },
        ],
      };
    }
  }

  return {
    allowed: true,
    verdict: findings.length > 0 ? "warn" : "allow",
    findings,
  };
}
