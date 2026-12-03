import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, open, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const reports = resolve(root, "../9router-reports");
const home = await mkdtemp(join(tmpdir(), "9router-candidate-"));
const data = resolve(root, "../9router-build-home/data");
const base = "http://127.0.0.1:20138";
const password = randomBytes(24).toString("hex");
const apiKey = randomBytes(24).toString("hex");
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/TOKEN|SECRET|PASSWORD|API_KEY|AUTH/.test(name)));
Object.assign(env, { HOME: home, DATA_DIR: data, PORT: "20138", HOSTNAME: "127.0.0.1", INITIAL_PASSWORD: password, JWT_SECRET: randomBytes(32).toString("hex"), NEXT_TELEMETRY_DISABLED: "1", AGY_CLI_ENABLED: "0" });
const db = new DatabaseSync(join(data, "db/data.sqlite"));
db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 1000;");
db.prepare("INSERT INTO apiKeys(id,key,name,machineId,isActive,createdAt,accessRestricted,accessAllow) VALUES(?,?,?,?,?,?,?,?)").run(randomUUID(), apiKey, "Candidate QA", "local-test", 1, new Date().toISOString(), 0, "[]");
db.close();
const log = await open(join(reports, "candidate-server.log"), "w");
const child = spawn(process.execPath, [join(root, ".next/standalone/custom-server.js")], { cwd: join(root, ".next/standalone"), env, stdio: ["ignore", log.fd, log.fd] });
await appendFile("/tmp/ag_active_pids.log", `${child.pid} 9router-candidate-qa\n`);
let browser;
try {
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try { ready = (await fetch(`${base}/api/v1/models`)).status !== 500; } catch {}
    if (!ready) await delay(100);
  }
  assert.ok(ready, "candidate did not start");
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const response = await fetch(`${base}/api/v1/models`, { headers });
  assert.equal(response.status, 200);
  const models = (await response.json()).data;
  assert.ok(models.some(({ id }) => id === "agy-cli/gemini-4-hydrogen-low"));
  const unauthorized = await fetch(`${base}/api/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "agy-cli/gemini-4-hydrogen-low", messages: [{ role: "user", content: "test" }], stream: false }) });
  assert.equal(unauthorized.status, 401);
  const disabled = await fetch(`${base}/api/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify({ model: "agy-cli/gemini-4-hydrogen-low", messages: [{ role: "user", content: "test" }], stream: false }) });
  assert.equal(disabled.status, 503);
  const unsupported = await fetch(`${base}/api/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify({ model: "agy-cli/gemini-4-hydrogen-low", messages: [{ role: "user", content: "test" }], tools: [{ type: "function", function: { name: "run", parameters: { type: "object", properties: {} } } }], stream: false }) });
  assert.equal(unsupported.status, 422);
  const errors = [];
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const login = await context.request.post(`${base}/api/auth/login`, { data: { password } });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${base}/dashboard/providers`, { waitUntil: "networkidle" });
  await page.getByText("Antigravity CLI", { exact: true }).first().waitFor({ timeout: 15000 });
  await page.screenshot({ path: join(reports, "candidate-providers.png"), fullPage: true });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ status: "PASS", models: models.length, unauthorized: unauthorized.status, disabledCli: disabled.status, browserErrors: errors.length, screenshot: "candidate-providers.png" }));
} finally {
  await browser?.close();
  child.kill("SIGTERM");
  const exited = await Promise.race([new Promise(resolve => child.once("exit", () => resolve(true))), delay(3000).then(() => false)]);
  if (!exited) child.kill("SIGKILL");
  await log.close();
  await rm(home, { recursive: true, force: true });
}
