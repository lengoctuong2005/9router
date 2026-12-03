import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyShellCommand, splitShellSegments, tokenizeShell } from "@/lib/agents/shellGuard.js";

describe("shellGuard", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shell-guard-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("tokenizes quotes, escapes, and splits chained commands accurately", () => {
    const tokens = tokenizeShell(`echo "rm -rf /" && FOO=1 rm -rf 'dir with spaces/a.txt' ; ls | wc -l`);
    const segments = splitShellSegments(tokens);
    expect(segments).toHaveLength(4);

    const findings = classifyShellCommand(`echo "rm -rf /" && FOO=1 rm -rf 'dir with spaces/a.txt' || git reset --hard`);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      op: "rm",
      paths: ["dir with spaces/a.txt"],
      worktreeLevel: false,
    });
    expect(findings[1]).toMatchObject({
      op: "git_reset_hard",
      worktreeLevel: true,
    });
  });

  it("ignores rm/destructive keywords inside quoted echo strings", () => {
    const findings = classifyShellCommand(`echo 'git reset --hard && rm -rf src/'`);
    expect(findings).toEqual([]);
  });

  it("detects rm, rmdir, mv, cp overwrite, truncate, redirect, and find -delete", () => {
    const existingDest = path.join(tmpDir, "existing.txt");
    fs.writeFileSync(existingDest, "old");

    const f1 = classifyShellCommand("rm -f a.js b.js && rmdir empty_dir && mv src.js dst.js");
    expect(f1.map((x) => x.op)).toEqual(["rm", "rmdir", "mv"]);
    expect(f1[0].paths).toEqual(["a.js", "b.js"]);
    expect(f1[2].paths).toEqual(["src.js", "dst.js"]);

    const cpOverwrite = classifyShellCommand("cp new.txt existing.txt", { cwd: tmpDir });
    expect(cpOverwrite).toHaveLength(1);
    expect(cpOverwrite[0]).toMatchObject({ op: "cp_overwrite", paths: ["existing.txt"] });

    const cpSafe = classifyShellCommand("cp new.txt brand_new.txt", { cwd: tmpDir });
    expect(cpSafe).toEqual([]);

    const cpForce = classifyShellCommand("cp -f a.txt b.txt");
    expect(cpForce).toHaveLength(1);
    expect(cpForce[0].op).toBe("cp_overwrite");

    const trunc = classifyShellCommand("truncate -s 0 app.log");
    expect(trunc).toHaveLength(1);
    expect(trunc[0]).toMatchObject({ op: "truncate", paths: ["app.log"] });

    const redir = classifyShellCommand("cat a.txt > out.txt 2>/dev/null && echo hi >> append.log");
    expect(redir).toHaveLength(1);
    expect(redir[0]).toMatchObject({ op: "redirect_overwrite", paths: ["out.txt"] });

    const findDel = classifyShellCommand("find tmp/ -name '*.bak' -delete");
    expect(findDel).toHaveLength(1);
    expect(findDel[0]).toMatchObject({ op: "find_delete", paths: ["tmp/"] });
  });

  it("detects inline python -c, node -e, and package manager clean scripts", () => {
    const py = classifyShellCommand(`python3 -c "import os; os.remove('secret.txt')"`);
    expect(py).toHaveLength(1);
    expect(py[0]).toMatchObject({ op: "python_destructive", paths: ["secret.txt"] });

    const nodeCmd = classifyShellCommand(`node -e "const fs=require('fs'); fs.rmSync('build', {recursive:true})"`);
    expect(nodeCmd).toHaveLength(1);
    expect(nodeCmd[0]).toMatchObject({ op: "node_destructive", paths: ["build"] });

    const pkg = classifyShellCommand("npm run clean && pnpm clean && yarn run clean:dist");
    expect(pkg).toHaveLength(3);
    expect(pkg.every((x) => x.op === "pkg_clean")).toBe(true);
  });

  it("classifies git destructive commands and worktree-level vs file-level scope", () => {
    expect(classifyShellCommand("git checkout main")[0]).toMatchObject({ op: "git_checkout", worktreeLevel: true });
    expect(classifyShellCommand("git checkout -f")[0]).toMatchObject({ op: "git_checkout", worktreeLevel: true });
    expect(classifyShellCommand("git checkout -b feature/new")).toEqual([]);
    expect(classifyShellCommand("git checkout -- src/a.js")[0]).toMatchObject({
      op: "git_checkout_files",
      paths: ["src/a.js"],
      worktreeLevel: false,
    });

    expect(classifyShellCommand("git switch feat")[0]).toMatchObject({ op: "git_switch", worktreeLevel: true });
    expect(classifyShellCommand("git switch -f main")[0]).toMatchObject({ op: "git_switch", worktreeLevel: true });
    expect(classifyShellCommand("git restore src/a.js")[0]).toMatchObject({ op: "git_restore", paths: ["src/a.js"], worktreeLevel: false });
    expect(classifyShellCommand("git restore .")[0]).toMatchObject({ op: "git_restore", worktreeLevel: true });
    expect(classifyShellCommand("git stash drop stash@{0}")[0]).toMatchObject({ op: "git_stash_drop", worktreeLevel: true });
    expect(classifyShellCommand("git stash clear")[0]).toMatchObject({ op: "git_stash_clear", worktreeLevel: true });
    expect(classifyShellCommand("git clean -fd")[0]).toMatchObject({ op: "git_clean", worktreeLevel: true });
    expect(classifyShellCommand("git reset --hard HEAD~1")[0]).toMatchObject({ op: "git_reset_hard", worktreeLevel: true });
    expect(classifyShellCommand("git rebase origin/main")[0]).toMatchObject({ op: "git_rebase", worktreeLevel: true });
  });

  it("unwraps transparent execution wrappers and detects socket/http inline exfil", () => {
    expect(classifyShellCommand("timeout -k 2 5 rm -f a.txt")[0]).toMatchObject({ op: "rm", paths: ["a.txt"] });
    expect(classifyShellCommand("nohup nice -n 5 ionice -c 2 stdbuf -o 0 git reset --hard")[0]).toMatchObject({ op: "git_reset_hard" });
    const pySock = classifyShellCommand(`python3 -c "import socket; s=socket.socket()"`, {
      taintContext: { untrustedRead: true },
    });
    expect(pySock).toHaveLength(1);
    expect(pySock[0]).toMatchObject({ verdict: "block", op: "tainted_network_exfil" });
    const nodeHttp = classifyShellCommand(`node -e "require('http').get('http://127.0.0.1')"`, {
      taintContext: { untrustedRead: true },
    });
    expect(nodeHttp).toHaveLength(1);
    expect(nodeHttp[0]).toMatchObject({ verdict: "block", op: "tainted_network_exfil" });
  });
});
