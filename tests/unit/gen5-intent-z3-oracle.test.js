import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeEvoiInterruptDecision,
  createExecutableContract,
  validateContractCompliance,
} from "@/lib/control/intentContract.js";
import {
  checkSmt2Formula,
  isZ3Available,
  probeVerilatorAvailability,
  verifyNumericInvariant,
} from "@/lib/control/z3Oracle.js";

describe("gen5 intentContract and z3Oracle", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gen5-intent-z3-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects real z3 and verilator availability and reports unavailable for missing binary", async () => {
    expect(isZ3Available()).toBe(true);
    expect(isZ3Available("/nonexistent/z3-missing-bin")).toBe(false);

    const verilator = probeVerilatorAvailability();
    expect(typeof verilator.available).toBe("boolean");
    if (verilator.available) {
      expect(typeof verilator.version).toBe("string");
      expect(verilator.bin).toBeTruthy();
    }

    const missing = await checkSmt2Formula("(check-sat)\n", {
      z3Bin: "/nonexistent/z3-missing-bin",
    });
    expect(missing.status).toBe("unavailable");
    expect(missing.model).toBeNull();
  });

  it("proves budget remaining >= 0 invariant as unsat with real z3", async () => {
    const res = await verifyNumericInvariant({
      declarations: [
        { name: "budget", sort: "Int" },
        { name: "spent", sort: "Int" },
        "(declare-const remaining Int)",
      ],
      assertions: [
        "(>= budget 0)",
        "(>= spent 0)",
        "(<= spent budget)",
        "(= remaining (- budget spent))",
        "(not (>= remaining 0))",
      ],
    });

    expect(res.status).toBe("unsat");
    expect(res.proven).toBe(true);
    expect(res.counterexample).toBeNull();
  });

  it("detects sat counterexample when invariant can be violated", async () => {
    const res = await verifyNumericInvariant({
      declarations: [
        "(declare-const budget Int)",
        "(declare-const spent Int)",
        "(declare-const remaining Int)",
      ],
      assertions: [
        "(>= budget 0)",
        "(>= spent 0)",
        "(= remaining (- budget spent))",
        "(not (>= remaining 0))",
      ],
    });

    expect(res.status).toBe("sat");
    expect(res.proven).toBe(false);
    expect(res.counterexample).toBeTruthy();
    expect(typeof res.counterexample.raw).toBe("string");
    const { budget, spent, remaining } = res.counterexample.values;
    expect(typeof budget).toBe("number");
    expect(typeof spent).toBe("number");
    expect(remaining).toBe(budget - spent);
    expect(remaining).toBeLessThan(0);
  });

  it("returns sat with model and unknown on malformed smt2 via checkSmt2Formula", async () => {
    const satRes = await checkSmt2Formula(
      "(declare-const x Int)\n(assert (> x 10))\n(check-sat)\n(get-model)\n"
    );
    expect(satRes.status).toBe("sat");
    expect(satRes.model).toContain("define-fun x");

    const invalidRes = await checkSmt2Formula("(not-a-valid-smt-cmd)\n");
    expect(invalidRes.status).toBe("unknown");
  });

  it("blocks mutations violating contract negativeConstraints and permits compliant ones", () => {
    const stagingDir = path.join(tmpDir, "9router-deploy-staging");
    const safeDir = path.join(tmpDir, "9router-gen-next");
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });

    const contract = createExecutableContract({
      id: "gen5-control",
      goal: "Add control modules inside isolated workspace",
      inputs: ["controlRegistry.js"],
      outputs: ["intentContract.js", "z3Oracle.js"],
      invariants: ["remaining >= 0"],
      negativeConstraints: [
        stagingDir,
        "~/.9router",
        "*.secret",
        "op:drop_table",
        { kind: "operation", pattern: "rm -rf", reason: "Destructive delete blocked" },
      ],
      reversibility: "reversible",
      maxInterruptBudget: 2,
    });

    const okResult = validateContractCompliance({
      contract,
      touchedPaths: [path.join(safeDir, "src/lib/control/intentContract.js")],
      operations: ["write_file", "run_vitest"],
    });
    expect(okResult.compliant).toBe(true);
    expect(okResult.allowed).toBe(true);
    expect(okResult.violations).toEqual([]);

    const badResult = validateContractCompliance({
      contract,
      touchedPaths: [
        path.join(stagingDir, "src/app.js"),
        "~/.9router/db.sqlite",
        path.join(safeDir, "keys.secret"),
      ],
      operations: ["drop_table users", "rm -rf /tmp/x"],
    });
    expect(badResult.compliant).toBe(false);
    expect(badResult.allowed).toBe(false);
    expect(badResult.violations.length).toBe(5);
    expect(badResult.violations.some((v) => v.reason === "Destructive delete blocked")).toBe(true);
  });

  it("enforces EVOI attention firewall across irreversibility, value threshold, and budget", () => {
    const irrDecision = computeEvoiInterruptDecision({
      uncertainty: 0.05,
      reversibility: "irreversible",
      expectedLossUsd: 1,
      interruptCostUsd: 10,
      usedInterrupts: 2,
      maxInterruptBudget: 2,
    });
    expect(irrDecision.interrupt).toBe(true);
    expect(irrDecision.action).toBe("interrupt");
    expect(irrDecision.reason).toBe("irreversible");
    expect(irrDecision.digest).toBeNull();

    const highEvoi = computeEvoiInterruptDecision({
      uncertainty: 0.6,
      reversibility: "reversible",
      expectedLossUsd: 5,
      interruptCostUsd: 0.5,
      usedInterrupts: 1,
      maxInterruptBudget: 2,
    });
    expect(highEvoi.interrupt).toBe(true);
    expect(highEvoi.action).toBe("interrupt");
    expect(highEvoi.evoi).toBeCloseTo(3.0);
    expect(highEvoi.reason).toBe("evoi_exceeds_cost");
    expect(highEvoi.remainingInterruptBudget).toBe(1);

    const lowEvoi = computeEvoiInterruptDecision({
      uncertainty: 0.2,
      reversibility: "partially_reversible",
      expectedLossUsd: 1,
      interruptCostUsd: 0.5,
      usedInterrupts: 0,
      maxInterruptBudget: 2,
    });
    expect(lowEvoi.interrupt).toBe(false);
    expect(lowEvoi.action).toBe("auto_proceed");
    expect(lowEvoi.reason).toBe("evoi_below_or_equal_cost");
    expect(lowEvoi.digest).toMatchObject({ mode: "digest", evoi: 0.2 });

    const budgetExhausted = computeEvoiInterruptDecision({
      uncertainty: 0.9,
      reversibility: "reversible",
      expectedLossUsd: 100,
      interruptCostUsd: 0.5,
      usedInterrupts: 2,
      maxInterruptBudget: 2,
    });
    expect(budgetExhausted.interrupt).toBe(false);
    expect(budgetExhausted.action).toBe("auto_proceed");
    expect(budgetExhausted.reason).toBe("interrupt_budget_exhausted");
    expect(budgetExhausted.remainingInterruptBudget).toBe(0);
    expect(budgetExhausted.digest).toMatchObject({
      mode: "digest",
      reason: "interrupt_budget_exhausted",
    });
  });
});
