import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";

const VALID_BIN_ERROR = new Set(["ENOENT", "EACCES"]);

function resolveCandidateBins(bin, fallbackAbs) {
  if (typeof bin !== "string" || bin.trim().length === 0 || bin.includes("\0")) {
    return [];
  }
  const trimmed = bin.trim();
  if (trimmed === pathBasename(trimmed) && fallbackAbs && fs.existsSync(fallbackAbs)) {
    return [trimmed, fallbackAbs];
  }
  return [trimmed];
}

function pathBasename(p) {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? p : p.slice(idx + 1);
}

export function isZ3Available(z3Bin = "z3") {
  const candidates = resolveCandidateBins(z3Bin, "/usr/bin/z3");
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { timeout: 2000, stdio: "pipe" });
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      return false;
    }
  }
  return false;
}

export function probeVerilatorAvailability(verilatorBin = "verilator") {
  const candidates = resolveCandidateBins(verilatorBin, "/usr/bin/verilator");
  for (const bin of candidates) {
    try {
      const raw = execFileSync(bin, ["--version"], {
        timeout: 2000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const match = /Verilator\s+([0-9]+(?:\.[0-9]+)*)/i.exec(raw);
      return {
        available: true,
        version: match ? match[1] : null,
        raw,
        bin,
      };
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      return {
        available: false,
        version: null,
        raw: null,
        bin: null,
      };
    }
  }
  return {
    available: false,
    version: null,
    raw: null,
    bin: null,
  };
}

function parseZ3Output(stdout, stderr, err) {
  const output = String(stdout || "").trim();
  const errOut = String(stderr || "").trim();
  const lines = output.length > 0 ? output.split(/\r?\n/) : [];
  let statusIdx = -1;
  let status = "unknown";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "sat" || line === "unsat" || line === "unknown") {
      status = line;
      statusIdx = i;
      break;
    }
  }

  if (statusIdx === -1 && (err?.killed || err?.signal === "SIGTERM")) {
    return {
      status: "unknown",
      model: null,
      output,
      stderr: errOut || "timeout",
    };
  }

  const tail = statusIdx >= 0 ? lines.slice(statusIdx + 1).join("\n").trim() : "";
  const model = status === "sat" && tail.length > 0 ? tail : null;

  return {
    status,
    model,
    output,
    stderr: errOut,
  };
}

function runZ3Once(bin, smt2Script, timeoutMs) {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      ["-smt2", "-in"],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err && VALID_BIN_ERROR.has(err.code)) {
          resolve({ enoent: err.code === "ENOENT", err, stdout, stderr });
          return;
        }
        resolve({ enoent: false, err, stdout, stderr });
      }
    );
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(smt2Script);
    }
  });
}

export async function checkSmt2Formula(
  smt2Script,
  { timeoutMs = 5000, z3Bin = "z3" } = {}
) {
  if (typeof smt2Script !== "string" || smt2Script.trim().length === 0 || smt2Script.includes("\0")) {
    const err = new Error("smt2Script must be a non-empty string without null bytes");
    err.statusCode = 400;
    throw err;
  }
  const safeTimeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, 60000)
      : 5000;
  const candidates = resolveCandidateBins(z3Bin, "/usr/bin/z3");
  if (candidates.length === 0) {
    return {
      status: "unavailable",
      model: null,
      output: "",
      stderr: "Invalid z3 binary path",
    };
  }

  let lastResult = null;
  for (const bin of candidates) {
    lastResult = await runZ3Once(bin, smt2Script, safeTimeout);
    if (!lastResult.enoent) {
      return parseZ3Output(lastResult.stdout, lastResult.stderr, lastResult.err);
    }
  }

  return {
    status: "unavailable",
    model: null,
    output: "",
    stderr: lastResult?.err?.message || "z3 binary unavailable",
  };
}

function normalizeDeclarations(declarations) {
  const list = Array.isArray(declarations)
    ? declarations
    : typeof declarations === "string"
      ? [declarations]
      : [];
  const out = [];
  for (const item of list) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
      continue;
    }
    if (item && typeof item === "object" && typeof item.name === "string" && item.name.trim()) {
      const sort = typeof item.sort === "string" && item.sort.trim() ? item.sort.trim() : "Int";
      out.push(`(declare-const ${item.name.trim()} ${sort})`);
    }
  }
  return out;
}

function normalizeAssertions(assertions) {
  const list = Array.isArray(assertions)
    ? assertions
    : typeof assertions === "string"
      ? [assertions]
      : [];
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    out.push(/^\(\s*assert\b/.test(trimmed) ? trimmed : `(assert ${trimmed})`);
  }
  return out;
}

function parseSmtValue(rawVal) {
  const s = rawVal.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const negMatch = /^\(\s*-\s+([0-9]+(?:\.[0-9]+)?)\s*\)$/.exec(s);
  if (negMatch) return -Number(negMatch[1]);
  const divMatch = /^\(\s*\/\s+(-?[0-9]+(?:\.[0-9]+)?)\s+(-?[0-9]+(?:\.[0-9]+)?)\s*\)$/.exec(s);
  if (divMatch && Number(divMatch[2]) !== 0) {
    return Number(divMatch[1]) / Number(divMatch[2]);
  }
  return s;
}

function parseSmtModel(modelText) {
  if (typeof modelText !== "string" || modelText.trim().length === 0) return {};
  const values = {};
  const re = /\(define-fun\s+([^\s()]+)\s+\(\)\s+([^\s()]+)\s+((?:\([^)]*\)|[^\s)]+))\s*\)/g;
  let match;
  while ((match = re.exec(modelText)) !== null) {
    values[match[1]] = parseSmtValue(match[3]);
  }
  return values;
}

export async function verifyNumericInvariant(
  { declarations = [], assertions = [] } = {},
  options = {}
) {
  const declLines = normalizeDeclarations(declarations);
  const assertLines = normalizeAssertions(assertions);
  if (assertLines.length === 0) {
    const err = new Error("verifyNumericInvariant requires at least one assertion");
    err.statusCode = 400;
    throw err;
  }

  const body = [...declLines, ...assertLines].join("\n");
  const checkResult = await checkSmt2Formula(`${body}\n(check-sat)\n`, options);

  if (checkResult.status === "sat") {
    const modelResult = await checkSmt2Formula(`${body}\n(check-sat)\n(get-model)\n`, options);
    const raw = modelResult.model || modelResult.output || null;
    return {
      proven: false,
      status: "sat",
      counterexample: raw ? { raw, values: parseSmtModel(raw) } : null,
    };
  }

  return {
    proven: checkResult.status === "unsat",
    status: checkResult.status,
    counterexample: null,
  };
}
