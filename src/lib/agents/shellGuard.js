import fs from "node:fs";
import path from "node:path";

const SEGMENT_SEPARATORS = new Set(["&&", "||", ";", "|", "\n"]);
const OVERWRITE_REDIRECTS = new Set([">", "1>", ">|", "&>"]);
const INLINE_DESTRUCTIVE_RE = /\b(remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync|truncate|truncateSync)\b/;
const INLINE_PATH_ARG_RE = /(?:remove|unlink|rmtree|rmSync|rmdirSync|unlinkSync|writeFile|writeFileSync|truncate|truncateSync|open)\s*\(\s*['"]([^'"]+)['"]/g;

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
    if (ch === ";" || ch === "|") {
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
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === ">") {
        break;
      }
      if (c === "&" && (command[i + 1] === "&" || command[i + 1] === ">")) {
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
    if (!w.quoted && (w.value === "sudo" || w.value === "env" || w.value === "command")) {
      idx += 1;
      while (idx < words.length && words[idx].value.startsWith("-")) {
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

    if (cmd === "python" || cmd === "python3" || cmd === "node") {
      const flag = cmd === "node" ? ["-e", "--eval"] : ["-c"];
      const idx = args.findIndex((t) => flag.includes(t.value));
      if (idx >= 0 && args[idx + 1]) {
        const code = args[idx + 1].value;
        if (INLINE_DESTRUCTIVE_RE.test(code)) {
          findings.push({
            op: `${cmd === "node" ? "node" : "python"}_destructive`,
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

  return findings;
}
